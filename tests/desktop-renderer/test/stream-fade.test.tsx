import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { ThinkingRow } from "../../../package/chat-ui-react/src/presentation/status_response/thinking.js"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const render = (content: string, frame?: number, enabled = true) => renderToStaticMarkup(
  <ChatContainer selectionCore={selectionCore}
    renderBuffer={createChatRenderBuffer([{
      id: "live-reply-1", type: "reply", content, streamId: "request-1",
      ...(frame === undefined ? {} : { tokenStream: { ownerId: "content:request-1", frame } }),
    }])}
    inputBuffer={{ push() {} }}
    {...(enabled ? { streamAnimation: "flowtoken-fade" as const } : {})}
  />,
)

test("Streamdown uses FlowToken fade keyframes for live text, preserving row identity", () => {
  const first = render("Hello", 1)
  const second = render("Hello world", 2)
  for (const html of [first, second]) {
    expect(html).toContain('data-row-id="live-reply-1"')
    expect(html).toContain('data-markdown-renderer="streamdown"')
    expect(html).toContain('data-sd-animate="true"')
    expect(html).toContain("--sd-duration:400ms")
    expect(html).not.toContain('class="markdown markdown--streaming"')
  }
  const css = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/chat_container/theme.css"), "utf8")
  expect(css).toContain("animation-name: ft-fadeIn")
  expect(first).toContain("Hello")
  expect(second).toContain("Hello ")
  expect(second).toContain("world")
})

test("live plain-text Thinking uses FlowToken fade without Markdown-it or Streamdown parsing", () => {
  const live = renderToStaticMarkup(<ThinkingRow item={{ id: "thinking", type: "thinking", content: "Suy luận trực tiếp",
    lifecycle: { status: "running", startedAtMs: 1 }, tokenStream: { ownerId: "thinking", frame: 1 } }}/>)
  const completed = renderToStaticMarkup(<ThinkingRow item={{ id: "thinking", type: "thinking", content: "Suy luận trực tiếp",
    lifecycle: { status: "completed", startedAtMs: 1, finishedAtMs: 1000 } }}/>)
  expect(live).toContain('class="chat-thinking__token-fade"')
  expect(live).not.toContain('data-markdown-renderer="streamdown"')
  expect(completed).not.toContain('chat-thinking__token-fade')
})

test("live prose uses Streamdown word spans without a second Markdown parser", () => {
  const html = render([
    "Khiến ta trưởng thành và mạnh mẽ hơn bao giờ",
    "",
    "Học cách yêu thương dù có đau lòng",
    "Học cách tin tưởng vào ngày mai",
    "Ta học cách chấp nhận những mất mát",
  ].join("\n"), 14)
  expect(html).toContain('data-markdown-renderer="streamdown"')
  expect(html).toContain('data-sd-animate="true"')
  expect(html).not.toContain('class="markdown markdown--streaming"')
})

test("saved and non-animated replies never replay a live streaming fade", () => {
  const history = render("**Completed**")
  expect(history).toContain('data-row-id="live-reply-1"')
  expect(history).toContain('data-streamdown="strong"')
  expect(history).toContain("Completed")
  expect(history).toContain('data-markdown-renderer="streamdown"')
  expect(history).not.toContain('data-sd-animate="true"')
  const otherCaller = render("Hello", 3, false)
  expect(otherCaller).toContain('data-row-id="live-reply-1"')
  expect(otherCaller).not.toContain('data-sd-animate="true"')
})

test("live and completed Streamdown use the same reply typography", () => {
  const live = render("Chữ trong lúc stream", 1)
  const completed = render("Chữ sau khi stream")
  expect(live).toContain('data-markdown-renderer="streamdown"')
  expect(completed).toContain('data-markdown-renderer="streamdown"')
  const css = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/chat_container/theme.css"), "utf8")
  expect(css).toContain("--chat-font-size: 13.5px")
  expect(css).not.toMatch(/\.hh-chat-container \.transcript-row--reply \.message\.assistant\s*\{[^}]*--chat-font-size:/)
  const sharedRule = css.match(/\.hh-chat-container \.transcript-row--reply \[data-markdown-renderer="streamdown"\] \{([^}]*)\}/)?.[1]
  for (const property of ["font-family", "font-size", "font-weight", "line-height", "letter-spacing"]) {
    const value = new RegExp(`(?:^|\\n)\\s*${property}:\\s*([^;]+);`)
    expect(sharedRule?.match(value)?.[1]).toBeTruthy()
  }
})

test("streaming Streamdown sanitizes model HTML rather than executing it", () => {
  const html = render('<img src=x onerror=alert(1)>\n\n**safe**', 1)
  expect(html).toContain("[Image ")
  expect(html).toContain("blocked: ")
  expect(html).not.toContain('<img src="x"')
  expect(html).toContain('data-streamdown="strong"')
})

test("live code uses Streamdown's same native code presenter as completed replies", () => {
  const html = render("~~~cpp\nint value = 1;\n~~~", 1)
  expect(html).toContain('data-streamdown="code-block"')
  expect(html).toContain('data-streamdown="code-block-copy-button"')
  expect(html).toContain("int value = 1;")
  expect(html).not.toContain("background:#f5f2f0")
})

test("completed code retains Streamdown's copy/download controls", () => {
  const html = render("~~~cpp\nint value = 1;\n~~~")
  expect(html).toContain('data-streamdown="code-block"')
  expect(html).toContain('data-streamdown="code-block-copy-button"')
  expect(html).toContain('data-streamdown="code-block-download-button"')
  expect(html).toContain("int value = 1;")
  expect(html).not.toContain("background:#f5f2f0")
})

test("completed replies retain Streamdown's KaTeX and GFM tables", () => {
  const html = render("Euler: $e^{i\\pi}+1=0$\n\n| X | Y |\n|---|---|\n| A | B |")
  expect(html).toContain("katex")
  expect(html).toContain('data-streamdown="table"')
  expect(html).toContain("Euler")
})
