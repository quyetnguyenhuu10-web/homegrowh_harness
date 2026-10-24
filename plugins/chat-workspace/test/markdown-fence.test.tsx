import { expect, test } from "bun:test"
import { markdownTokenToHtml, stableMarkdownFences } from "../../../package/chat-workspace/src/presentation/chat_container/markdown.js"

test("certifies complete top-level fences only when their closing line has LF", () => {
  const source = [
    "Intro *emphasis* and [link](https://example.org).",
    "",
    "```typescript",
    "const message = 'hello'",
    "```",
    "",
    "~~~shell",
    "echo hi",
    "~~~~ ",
    "",
  ].join("\n")
  const fences = stableMarkdownFences(source)
  expect(fences).toHaveLength(2)
  expect(fences.map(x => x.content)).toEqual(["const message = 'hello'\n", "echo hi\n"])
  expect(fences.map(x => x.markup)).toEqual(["```", "~~~"])
  for (const item of fences) {
    expect(source.slice(item.start, item.end).endsWith("\n")).toBe(true)
    expect(item.end).toBeGreaterThan(item.start)
    expect(item.endLine - item.startLine).toBeGreaterThanOrEqual(2)
    expect(item.html).toBe(markdownTokenToHtml(source.slice(item.start, item.end)))
  }
})

test("rejects unfinished fences and code fences owned by other block grammars", () => {
  const rejected = [
    "```\n", "~~~\n", "```typescript\ncode\n", "```js\ncode\n```",
    "```js\ncode\n```not-close\n", "````js\ncode\n```\n",
    "~~~\ncode\n```\n", "```\ncode\n~~~\n",
    "    code block\n", "\tcode block\n",
    "- item\n  ```ts\n  x\n  ```\n",
    "> ```ts\n> x\n> ```\n",
    "Text with `inline code` and **strong**\n",
    "~~~\ncode\n~~~~stuff\n",
    "```\rclosed by lone CR\r```\r",
  ]
  for (const text of rejected) {
    expect(stableMarkdownFences(text)).toEqual([])
  }
  expect(stableMarkdownFences("````ts\nconst ok = 1\n````\n")).toHaveLength(1)
  expect(stableMarkdownFences("```js\nconst ok = 1\n  ```  \n")).toHaveLength(1)
  expect(stableMarkdownFences("~~~\r\nhello\r\n~~~\r\n")).toHaveLength(1)
})

test("all enabled markdown-it rule families coexist with certified code fences", () => {
  const context = [
    // Block rules: tables, indented code, fence, blockquote, horizontal rule,
    // lists, reference definitions, headings (ATX and Setext), paragraphs.
    "# Heading",
    "Setext heading",
    "---------------",
    "> Quote with *emphasis*",
    "",
    "1. First",
    "2. Second",
    "   - Nested",
    "",
    "- [x] Checked task",
    "- [ ] Unchecked task",
    "",
    "| Col 1 | Col 2 |",
    "| :---- | ----: |",
    "| a     | 12    |",
    "",
    "    indented code",
    "",
    "---",
    "",
    // Inline rules: text, linkify, newline, escapes, inline code,
    // strikethrough, emphasis, explicit links, images, autolinks, entities.
    "A **bold** and *italic* ~~strike~~ escaped \\* text.",
    "[Ref][ref] and [direct](https://example.com), https://example.org",
    "![Alt](https://example.com/a.png), <https://example.net>, &amp; and `code`.",
    "[ref]: https://example.com/ref",
    "",
    "```json",
    '{ "ok": true }',
    "```",
    "",
  ].join("\n")
  const items = stableMarkdownFences(context)
  expect(items).toHaveLength(1)
  expect(items[0]?.content).toBe('{ "ok": true }\n')
  expect(items[0]?.html).toContain('class="language-json"')
  const html = markdownTokenToHtml(context)
  for (const part of ["<h1>", "<h2>", "<blockquote>", "<ol>", "<ul>", "<table>",
    "task-list-item", "<strong>", "<em>", "<s>", "<code>", "<hr", "<img", "<a ", "<pre>"])
    expect(html).toContain(part)
})

test("certified code slices are unchanged by representative arbitrary stream suffixes", () => {
  const bases = [
    "```js\nconst a = 1\n```\n",
    "~~~python\nprint('hi')\n~~~\n",
    "````c++\n```\nint a;\n````\n",
    "# Heading\n\n```rs\nfn main() {}\n```\n",
    "> quote\n\n| a | b |\n|--|--|\n| x | y |\n\n```txt\none\n```\n",
    "- [x] task\n\n- another\n\n```ts\nconst t = 1\n```\n",
    "[jump][id]\n\n```html\n<div>raw</div>\n```\n",
    "    indented code\n\n~~~text\nx\n~~~\n",
    "```js\ncode\n```\n\n~~~rust\nfn test() {}\n~~~\n",
    "<div>html is escaped</div>\n\n```sh\necho safe\n```\n",
  ]
  const suffixes = [
    "", "x", "a\n", "\n", "```", "~~~", "````\n", "  ```\n",
    "# New heading\n", "- list\n- item\n", "> quote\n", "| a | b |\n|--|--|\n",
    "[id]: https://example.com\n", "```js\na\n```\n", "    indented\n",
    "~~~\nb\n~~~\n", "\r\n", "## New heading\n\nparagraph\n",
  ]
  let checked = 0
  for (const base of bases) {
    const certified = stableMarkdownFences(base)
    expect(certified.length).toBeGreaterThan(0)
    for (const suffix of suffixes) {
      const extended = stableMarkdownFences(base + suffix)
      for (const original of certified) {
        expect(extended.some(item => JSON.stringify(item) === JSON.stringify(original))).toBe(true)
        checked++
      }
    }
  }
  expect(checked).toBeGreaterThanOrEqual(180)
})

test("whole preceding Markdown HTML is not stable: global references can change it", () => {
  const source = "[click][target]\n\n```text\nfrozen\n```\n"
  const after = source + "\n[target]: https://example.com\n"
  expect(markdownTokenToHtml(source)).not.toEqual(markdownTokenToHtml(after))
  expect(stableMarkdownFences(source)).toEqual(stableMarkdownFences(after))
})
