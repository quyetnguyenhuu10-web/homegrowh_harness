import { expect, test } from "bun:test"
import {
  createMarkdownBlockPipeline, diffMarkdownBlocks, markdownRenderBlocks, markdownTokenToHtml,
} from "../../../package/chat-workspace/src/presentation/chat_container/markdown.js"

test("all popular Markdown formatting is supported with stable block identities", () => {
  const source = [
    "## Heading",
    "",
    "**bold** and __bold__, *italic* and _italic_, ++underlined++ and ~~struck~~.",
    "",
    "- bullet with **bold**",
    "  - nested ++underlined++",
    "- [x] Done",
    "- [ ] Todo",
    "",
    "1. First",
    "2. Second",
    "",
    "> Quoted *italic*",
    "",
    "| Name | State |",
    "| --- | --- |",
    "| one | two |",
    "",
    "```ts",
    "const stable = true",
    "```",
    "",
    "---",
    "",
  ].join("\n")
  const blocks = markdownRenderBlocks(source)
  expect(blocks.map(block => block.html).join("")).toBe(markdownTokenToHtml(source))
  expect(new Set(blocks.map(block => block.id)).size).toBe(blocks.length)
  expect(blocks.map(block => block.kind)).toEqual([
    "heading", "paragraph", "list", "list", "blockquote", "table", "code", "rule",
  ])
  expect(blocks[1]?.marks).toEqual(["bold", "italic", "underline", "strike"])
  expect(blocks[1]?.html).toContain("<strong>bold</strong>")
  expect(blocks[1]?.html).toContain("<em>italic</em>")
  expect(blocks[1]?.html).toContain("<ins>underlined</ins>")
  expect(blocks[2]?.marks).toContain("checkbox")
  expect(blocks[2]?.marks).toContain("underline")
  expect(blocks[2]?.html).toContain("checked=\"\"")
  expect(blocks[2]?.html).toContain('class="task-list-item-checkbox"')
  expect(blocks[6]?.certified).toBe(true)
  expect(blocks.filter(block => block.certified)).toHaveLength(1)
  expect(markdownTokenToHtml("++unfinished")).toContain("++unfinished")
  expect(markdownTokenToHtml("<u>unsafe raw HTML</u>")).not.toContain("<u>")
})

test("Markdown render blocks agree with markdown-it when list grammar or references change", () => {
  const cases = [
    "", "abc", "**bo", "**bold**", "*it*\n\n", "++line++\n\n", "~~removed~~\n\n",
    "- one\n", "- one\n\n", "- one\n\n- two\n",
    "- one\n\n- two\n\n# Done\n",
    "- [x] completed\n\n# End\n",
    "- [x] completed\n\n# End\n[x]: https://example.org\n",
    "[link][ref]\n\n# End\n", "[link][ref]\n\n# End\n[ref]: https://example.org\n",
    "a\n---\n", "a\n- b\n", "a\n\n---\n", "\r", "\r\n",
    "\tcode\n", "```js\na\n```\n", "> quote\n\n", "| x | y |\n|---|---|\n| a | b |\n",
    "😀 **unicode**\r\n\r\n", "# a\n\n```js\nconsole.log(1)\n```\n\n- [ ] task\n",
  ]
  for (const source of cases) {
    const blocks = markdownRenderBlocks(source)
    expect(blocks.map(block => block.html).join("")).toBe(markdownTokenToHtml(source))
    for (const block of blocks) {
      expect(block.start).toBeGreaterThanOrEqual(0)
      expect(block.end).toBeLessThanOrEqual(source.length)
      expect(block.end).toBeGreaterThanOrEqual(block.start)
    }
  }
})

test("stream pipeline emits only changed block HTML and preserves unchanged DOM", () => {
  const pipeline = createMarkdownBlockPipeline()
  const first = pipeline.push("**Hello**\n\n")
  expect(first.mutations).toMatchObject([{ type: "insert", block: {
    kind: "paragraph", html: "<p><strong>Hello</strong></p>\n",
  } }])
  expect(pipeline.push("").mutations).toEqual([])
  const second = pipeline.push("- [x] Task\n")
  expect(second.mutations).toMatchObject([{ type: "insert", block: { kind: "list" } }])
  expect(pipeline.push("- [ ] Next\n").mutations).toMatchObject([
    { type: "update", block: { kind: "list" } },
  ])
  const end = pipeline.push("\n# End\n")
  expect(end.mutations).toMatchObject([{ type: "insert", block: { kind: "heading" } }])
  expect(end.order).toHaveLength(3)
  expect(pipeline.blocks().map(block => block.html).join(""))
    .toBe(markdownTokenToHtml("**Hello**\n\n- [x] Task\n- [ ] Next\n\n# End\n"))
  pipeline.reset()
  expect(pipeline.blocks()).toEqual([])
  expect(pipeline.push("*again*\n\n").mutations).toHaveLength(1)
})

test("late reference definitions really do update existing checkboxes and links", () => {
  const source = "- [x] Done\n\n# Barrier\n\n[ref][new]\n\n"
  const before = markdownRenderBlocks(source)
  const after = markdownRenderBlocks(source + "[x]: https://example.com/check\n[new]: https://example.org\n")
  const changes = diffMarkdownBlocks(before, after)
  expect(changes).toHaveLength(2)
  expect(changes.every(change => change.type === "update")).toBe(true)
  expect(before[0]?.marks).toContain("checkbox")
  expect(before[0]?.certified).toBe(false)
  expect(after[0]?.html).toContain('href="https://example.com/check"')
  expect(after[2]?.html).toContain('href="https://example.org"')
  expect(markdownRenderBlocks(source + "[z]: /unused\n").map(x => x.html))
    .toEqual(before.map(x => x.html))
})

test("list looseness is not prematurely frozen", () => {
  const initial = "- one\n"
  const extended = "- one\n\n- two\n"
  const older = markdownRenderBlocks(initial)
  const newer = markdownRenderBlocks(extended)
  expect(older[0]?.html).not.toBe(newer[0]?.html)
  expect(diffMarkdownBlocks(older, newer)).toMatchObject([{ type: "update", block: { kind: "list" } }])
})

test("incremental diff reproduces every new full Markdown parse across arbitrary token chunking", () => {
  const cases = [
    "**bold** *italic* ++underline++\n\n",
    "- [x] ticked\n- [ ] unticked\n\n# Heading\n",
    "- first\n\n- second\n\n## Stop\n",
    "[ref][later]\n\n[later]: https://example.org\n",
    "| x | y |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1\n```\n",
    "++open and close++\n\n- item **strong**\n\n# Next\n",
  ]
  for (const text of cases) {
    for (const width of [1, 2, 3, 5, 9]) {
      const pipeline = createMarkdownBlockPipeline()
      const dom = new Map<string, string>()
      for (let cursor = 0; cursor < text.length; cursor += width) {
        const snapshot = pipeline.push(text.slice(cursor, cursor + width))
        for (const mutation of snapshot.mutations) {
          if (mutation.type === "remove") dom.delete(mutation.id)
          else dom.set(mutation.block.id, mutation.block.html)
        }
        expect(snapshot.order.map(id => dom.get(id)).join(""))
          .toBe(markdownTokenToHtml(text.slice(0, cursor + width)))
      }
    }
  }
})
