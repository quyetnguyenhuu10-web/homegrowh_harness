import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { copyMarkdownCode, createMarkdownPipeline, markdownTokenToHtml, renderMarkdown } from "../../../package/chat-ui-react/src/presentation/chat_container/markdown.js"

test("Markdown pipeline supports CommonMark and GitHub formatting", () => {
  const html = markdownTokenToHtml([
    "# First heading",
    "## Second heading",
    "### Third heading",
    "",
    "**Bold**, *italic*, ~~removed~~ and `code`.",
    "",
    "> Quoted **text**",
    "",
    "- One",
    "  - Nested",
    "1. First",
    "2. Second",
    "",
    "- [x] Finished",
    "- [ ] Pending",
    "",
    "| Name | Value |",
    "| :--- | ---: |",
    "| Item | 42 |",
    "",
    "---",
    "",
    "```ts",
    "const greeting = '<hello>';",
    "```",
    "",
    "[Docs](https://example.com/path) and https://example.org",
    "",
    "![Diagram](https://example.com/diagram.png)",
  ].join("\n"))
  for (const fragment of [
    "<h1>First heading</h1>", "<h2>Second heading</h2>", "<h3>Third heading</h3>",
    "<strong>Bold</strong>", "<em>italic</em>", "<s>removed</s>", "<code>code</code>",
    "<blockquote>", "<ul>", "<ol>", "<table>", "<thead>", "<tbody>",
    "<th", "<td", ">42</td>", "<hr", 'class="language-ts"',
    "&lt;hello&gt;", "task-list-item-checkbox", 'checked=""', 'disabled=""',
    'target="_blank"', 'rel="noopener noreferrer"', 'loading="lazy"',
  ]) expect(html).toContain(fragment)
  expect(html).toContain('href="https://example.com/path"')
  expect(html).toContain('href="https://example.org"')
  expect(html).toContain('src="https://example.com/diagram.png"')
})

test("Markdown HTML is non-executable and URLs use safe protocols", () => {
  const html = markdownTokenToHtml([
    '<script>alert("bad")</script>',
    '<img src=x onerror=alert(2)>',
    '<iframe src="https://example.com"></iframe>',
    '[Click](javascript:alert%281%29)',
    '[Inject](data:text/html;base64,PHNjcmlwdD4=)',
    '![Bad](javascript:alert%281%29)',
    '[Safe](https://example.com/?a=1&b=2)',
  ].join("\n\n"))
  expect(html).toContain("&lt;script&gt;")
  expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;")
  expect(html).not.toContain("<script")
  expect(html).not.toContain("<iframe")
  expect(html).not.toContain('href="javascript:')
  expect(html).not.toContain('href="data:')
  expect(html).not.toContain('src="javascript:')
  expect(html).toContain('href="https://example.com/?a=1&amp;b=2"')
})

test("Streaming Markdown pipeline accepts tokens and returns cumulative HTML", () => {
  const pipeline = createMarkdownPipeline()
  expect(pipeline.value()).toBe("")
  const partial = pipeline.push("**bo")
  expect(partial).toContain("**bo")
  expect(partial).not.toContain("<strong>")
  expect(pipeline.push("ld**")).toContain("<strong>bold</strong>")
  const html = pipeline.push("\n\n| A | B |\n| --- | --- |\n| 1 | 2 |")
  expect(html).toContain("<strong>bold</strong>")
  expect(html).toContain("<table>")
  expect(pipeline.value()).toBe(html)
  pipeline.reset()
  expect(pipeline.value()).toBe("")
  expect(pipeline.push("# New")).toContain("<h1>New</h1>")
})

test("Reply renderer uses Streamdown while the legacy Markdown pipeline stays callable", () => {
  const markdown = "### Formatted\n\n| A | B |\n| --- | --- |\n| 1 | 2 |"
  const standalone = renderToStaticMarkup(renderMarkdown(markdown))
  expect(standalone).toContain('<div class="markdown">')
  expect(standalone).toContain("<table>")
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore}
    renderBuffer={createChatRenderBuffer([{ type: "reply", id: "reply", content: markdown }])}
    inputBuffer={{ push() {} }}/>)
  expect(html).toContain('data-markdown-renderer="streamdown"')
  expect(html).toContain('data-streamdown="heading-3"')
  expect(html).toContain('data-streamdown="table"')
  expect(html).not.toContain("md-list")
  const theme = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container/theme.css"), "utf8")
  for (const selector of [".markdown h1", ".markdown blockquote", ".markdown ul",
    ".markdown ol", ".markdown table", ".markdown pre", ".markdown img", ".task-list-item-checkbox"]) {
    expect(theme).toContain(selector)
  }
})

test("fenced and indented code blocks have an independent Copy / check control", () => {
  const content = ["```ts", "const x = '<unsafe>';", "```", "", "    echo hello", "", "`inline`"].join("\n")
  const html = markdownTokenToHtml(content)
  expect(html.match(/class="markdown-codeblock__copy"/g)).toHaveLength(2)
  expect(html.match(/class="markdown-codeblock__icon--check"/g)).toHaveLength(2)
  expect(html).toContain('&lt;unsafe&gt;')
  expect(html).not.toContain('<unsafe>')
  expect(html).toContain('<pre><code class="language-ts">')
  expect(html).toContain('<pre><code>echo hello')
  expect(html).toContain('<code>inline</code>')
  expect(renderToStaticMarkup(renderMarkdown(content))).toContain('aria-label="Copy code"')
})

test("code Copy shows the check only after successful caller clipboard confirmation", async () => {
  const states = new Set<string>()
  const labels: string[] = []
  let disabled = false
  const button = {
    get disabled() { return disabled },
    set disabled(value: boolean) { disabled = value },
    classList: {
      add(value: string) { states.add(value) },
      remove(value: string) { states.delete(value) },
    },
    title: "Copy code",
    setAttribute(_key: string, value: string) { labels.push(value) },
    closest() { return { querySelector() { return { textContent: "const x = 1;\n" } } } },
  } as unknown as HTMLButtonElement
  let confirm!: () => void
  const awaiting = copyMarkdownCode(button, async (value) => {
    expect(value).toBe("const x = 1;")
    await new Promise<void>(done => { confirm = done })
  })
  expect(disabled).toBe(true)
  expect(states.has("is-copied")).toBe(false)
  confirm()
  await awaiting
  expect(disabled).toBe(false)
  expect(states.has("is-copied")).toBe(true)
  expect(button.title).toBe("Copied")
  expect(labels.at(-1)).toBe("Copied")

  await copyMarkdownCode(button, async () => { throw Error("Not permitted") })
  expect(states.has("is-copied")).toBe(false)
  expect(button.title).toBe("Clipboard unavailable")
  expect(labels.at(-1)).toBe("Clipboard unavailable")
})
