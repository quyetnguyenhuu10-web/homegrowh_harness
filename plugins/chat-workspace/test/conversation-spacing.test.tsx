import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import { thinking } from "../../../package/chat-ui-react/src/presentation/status_response/thinking.js"
import { getWebKeywordColor, setWebKeywordColor } from "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"

test("Thinking has an English disclosure and expanded text, without a bubble background", () => {
  const label = renderToStaticMarkup(thinking("PRIVATE REASONING", 8))
  expect(label).toContain('data-status="completed"')
  expect(label).toContain('class="chat-thinking__title">Thought for 8s</span>')
  expect(label).toContain("PRIVATE REASONING")
  expect(label).toContain("chat-thinking__content")
  expect(label).toContain("chat-thinking__summary")
  expect(label).toContain("chat-thinking__chevron is-open")
  expect(label).toContain('aria-expanded="true"')
  expect(label).not.toContain("chat-thinking__body")
  expect(label).not.toContain("background: #242424")
  expect(renderToStaticMarkup(thinking("unused"))).toContain(">Thought</span>")
  const css = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/status_response/thinking.css"), "utf8")
  expect(css).toContain(".chat-thinking__title")
  expect(css).toContain("background: transparent")
  expect(css).not.toContain("border-radius")
  expect(css).toContain(".chat-thinking__content")
  expect(css).not.toContain("thinking-text-scan")
  const shared = readFileSync(join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/tools/styles.css"), "utf8")
  expect(shared).toContain(".chat-thinking__title")
  expect(shared).toContain("animation: tool-heading-sweep var(--tool-sweep-pass) linear infinite")
  expect(shared).toContain("background-clip: text")
  expect(shared).toContain("prefers-reduced-motion")
})

test("User bubbles are separate from the contiguous AI thinking/tool/reply group", () => {
  const renderBuffer = createChatRenderBuffer([
    { id: "user-1", type: "user", content: "Question" },
    { id: "thinking-1", type: "thinking", content: "Reasoning", seconds: 2 },
    { id: "tool-1", type: "tool", name: "shell", payload: { command: "echo ok", output: "ok", description: "" } },
    { id: "reply-1", type: "reply", content: "Answer" },
    { id: "user-2", type: "user", content: "Follow-up" },
  ])
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={renderBuffer} inputBuffer={{ push() {} }}/>)
  for (const id of ["user-1", "user-2"]) {
    expect(html).toContain(`data-row-id="${id}" class="transcript-row transcript-row--user transcript-row--user-bubble-group"`)
  }
  for (const [id, type] of [["thinking-1", "thinking"], ["tool-1", "tool"], ["reply-1", "reply"]]) {
    expect(html).toContain(`data-row-id="${id}" class="transcript-row transcript-row--${type} transcript-row--ai-bubble-group"`)
  }
})

test("Web search keyword color reaches the actual ChatContainer and search tool row", () => {
  const original = getWebKeywordColor()
  const buffer = createChatRenderBuffer([{
    id: "web-search-1", type: "tool", name: "web",
    payload: { action: "search", target: "vnexpress news", success: true,
      result: { action: "search", query: "vnexpress news", engine: "bing", engines: ["bing"],
        results: [{ title: "News", url: "https://example.org", snippet: "news", engine: "bing" }] } },
  }])
  const render = () => renderToStaticMarkup(<ChatContainer selectionCore={selectionCore}
    renderBuffer={buffer} inputBuffer={{ push() {} }}/>)
  try {
    setWebKeywordColor("#12ab34")
    const first = render()
    expect(first).toContain("--chat-web-keyword-color:#12AB34")
    expect(first).toContain("web-search-tool__query")
    expect(first).toContain("vnexpress news")
    setWebKeywordColor("#c54387")
    const second = render()
    expect(second).toContain("--chat-web-keyword-color:#C54387")
    expect(second).not.toContain("--chat-web-keyword-color:#12AB34")
  } finally { setWebKeywordColor(original) }
})

test("Empty conversation shows Codex-style guidance without the star icon", () => {
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={createChatRenderBuffer()} inputBuffer={{ push() {} }}/>)
  expect(html).toContain("What should we build?")
  expect(html).toContain("Describe a task and let Homegrowth Harness work through it.")
  expect(html).toContain("empty-chat__suggestions")
  expect(html).not.toContain("empty-logo")
  expect(html).not.toContain("✳")
})

test("Tool and user/AI bubble gaps are independently configurable", () => {
  const directory = join(import.meta.dir, "../../../package/chat-ui-react/src/presentation/chat_container")
  const bubble = readFileSync(join(directory, "bubble_group_spacing.css"), "utf8")
  const tool = readFileSync(join(directory, "tool_group_spacing.css"), "utf8")
  expect(bubble).toContain("--bubble-user-to-ai-gap: 8px")
  expect(bubble).toContain("--bubble-ai-to-user-gap: 36px")
  expect(bubble).toContain("--bubble-user-to-user-gap: 24px")
  expect(tool).toContain("--tool-group-item-gap: 0px")
  expect(tool).toContain("--tool-group-boundary-gap: 12px")
  expect(tool).toContain(".transcript-row--tool:has(+ .transcript-row--tool)")
  expect(tool).toContain(".transcript-row--user:has(+ .transcript-row--tool)")
  expect(tool).toMatch(/\.transcript-row--user:has\(\+ \.transcript-row--tool\) \{\s*padding-bottom: var\(--bubble-user-to-ai-gap\)/)
})

test("Chat Container typography shares the 14px size across all text surfaces", () => {
  const root = join(import.meta.dir, "../../../package/chat-ui-react/src/presentation")
  const paths = [
    "chat_container/theme.css",
    "chat_container/composer.css",
    "status_response/thinking.css",
    "tools/styles.css",
    "tools/terminal/styles.css",
    "menu_model/styles.css",
  ]
  const styles = paths.map(path => readFileSync(join(root, path), "utf8"))
  expect(styles[0]).toContain("--chat-font-size: 14px")
  expect(styles[0]).toContain("font-size: var(--chat-font-size)")
  expect(styles[3]).toContain("--tool-text-size: var(--chat-font-size)")
  for (const css of styles) {
    expect(css).not.toMatch(/(?<![-\w])font-size:\s*(?!var\(--chat-font-size\)|inherit)[\d.]+(?:px|em)/)
    expect(css).not.toMatch(/\bfont:\s*(?:\d{3}\s+)?[\d.]+(?:px|em)\//)
  }
})
