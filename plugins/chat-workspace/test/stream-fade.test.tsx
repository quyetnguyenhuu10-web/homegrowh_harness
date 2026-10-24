import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "../../../package/chat-workspace/src/presentation/chat_container/container.public.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/presentation/chat_container/buffers.js"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const render = (content: string, frame?: number, enabled = true) => renderToStaticMarkup(
  <ChatContainer
    renderBuffer={createChatRenderBuffer([{
      id: "live-reply-1", type: "reply", content, streamId: "request-1",
      ...(frame === undefined ? {} : { tokenStream: { ownerId: "content:request-1", frame } }),
    }])}
    inputBuffer={{ push() {} }}
    {...(enabled ? { streamAnimation: "flowtoken-fade" as const } : {})}
  />,
)

test("FlowToken fades real live reply text in 0.4s with stable stream row identity", () => {
  const first = render("Hello", 1)
  const second = render("Hello world", 2)
  for (const html of [first, second]) {
    expect(html).toContain('data-row-id="live-reply-1"')
    expect(html).toContain("animation-name:ft-fadeIn")
    expect(html).toContain("animation-duration:0.4s")
    expect(html).toContain("animation-timing-function:ease-out")
  }
  expect(first).toContain("Hello")
  expect(second).toContain("Hello world")
})

test("streamed prose respects normal inline line wrapping instead of FlowToken's pre-wrap blocks", () => {
  const html = render([
    "Khiến ta trưởng thành và mạnh mẽ hơn bao giờ",
    "",
    "Học cách yêu thương dù có đau lòng",
    "Học cách tin tưởng vào ngày mai",
    "Ta học cách chấp nhận những mất mát",
  ].join("\n"), 14)
  expect(html).toContain('class="markdown markdown--streaming"')
  expect(html).toContain("animation-name:ft-fadeIn")
  // FlowToken sets these inline styles. The stream-only rule must override
  // both to stop arbitrary SSE chunk boundaries from changing text geometry.
  expect(html).toContain("white-space:pre-wrap;display:inline-block")
  const css = readFileSync(resolve(import.meta.dir, "../../../package/chat-workspace/src/presentation/chat_container/theme.css"), "utf8")
  const prose = css.match(/\.hh-chat-container \.markdown--streaming span\[style\*="ft-fadeIn"\]:not\(pre span\):not\(code span\) \{([^}]*)\}/)?.[1]
  expect(prose).toContain("display: inline !important")
  expect(prose).toContain("white-space: normal !important")
  expect(prose).not.toContain("animation:") // the real 0.4s opacity fade remains intact
})

test("historical and default UI replies are unchanged, without a replayed fade", () => {
  const history = render("**Completed**")
  // A historical native stream ID is not globally unique across restarts.
  // Use its durable DB ID, never a reused provider-0/provider-1 identity.
  expect(history).toContain('data-row-id="live-reply-1"')
  expect(history).toContain("<strong>Completed</strong>")
  expect(history).not.toContain("ft-fadeIn")
  const otherCaller = render("Hello", 3, false)
  expect(otherCaller).toContain('data-row-id="live-reply-1"')
  expect(otherCaller).not.toContain("ft-fadeIn")
})

test("FlowToken only parses HTML already escaped by the established Markdown renderer", () => {
  const html = render('<img src=x onerror=alert(1)>\n\n**safe**', 1)
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;")
  expect(html).not.toContain('<img src="x"')
  expect(html).toContain("<strong>")
})

test("FlowToken does not replace code fences with its own bright nested syntax bubble", () => {
  const html = render("```cpp\nint value = 1;\n```", 1)
  expect(html).toContain('<pre><code class="language-cpp">int value = 1;')
  expect(html).toContain('markdown-codeblock__copy')
  expect(html).toContain('markdown-codeblock__icon--check')
  expect(html).not.toContain('class="relative"')
  expect(html).not.toContain("background:#f5f2f0")
})
