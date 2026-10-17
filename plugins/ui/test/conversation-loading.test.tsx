import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { ConversationLoading } from "../src/desktop/conversation_loading.js"
import { ChatContainer, createChatRenderBuffer } from "../src/chat_container/container.public.js"

test("conversation loading renders two continuously staggered vector arrows", () => {
  const html = renderToStaticMarkup(<ConversationLoading/>)
  const svg = readFileSync(new URL("../src/desktop/homegrowth_harness.svg", import.meta.url), "utf8")
  expect(html).toContain('role="status"')
  expect(html).toContain('aria-label="Đang tải hội thoại"')
  expect(html).toContain('mask-image:url(&quot;./homegrowth_harness.svg&quot;)')
  expect(html).toContain('class="desktop-conversation-loading__arrows"')
  expect(html.match(/class="desktop-conversation-loading__arrow"/g)).toHaveLength(2)
  expect(html).not.toContain("data:image/")
  expect(svg.match(/<path d=/g)).toHaveLength(3)
  expect(svg).not.toContain("<image")
})

test("failed history opens retain a readable error", () => {
  const html = renderToStaticMarkup(<ConversationLoading failure="Không thể đọc lịch sử"/>)
  expect(html).toContain("Không thể đọc lịch sử")
  expect(html).toContain("desktop-conversation-loading__error")
})

test("selecting a conversation covers only the transcript while the composer remains visible", () => {
  const buffer = createChatRenderBuffer([{ type: "user", id: "loaded", content: "History behind loader" }])
  const html = renderToStaticMarkup(<ChatContainer renderBuffer={buffer}
    inputBuffer={{ push() {} }} transcriptOverlay={<ConversationLoading/>}/>)
  const css = readFileSync(new URL("../src/desktop/styles.css", import.meta.url), "utf8")
  expect(html).toContain('class="chat-transcript-region"')
  expect(html).toContain('class="chat-transcript"')
  expect(html).toContain("History behind loader")
  expect(html).toContain('class="desktop-conversation-loading"')
  expect(html).toContain('class="composer-area"')
  expect(html.indexOf('class="chat-transcript-region"')).toBeLessThan(html.indexOf('class="composer-area"'))
  expect(html.indexOf('class="desktop-conversation-loading"')).toBeLessThan(html.indexOf('class="composer-area"'))
  expect(css).toContain('.chat-transcript-region > .desktop-conversation-loading')
  expect(css).toContain('position: absolute')
})

test("small arrows overlap briefly, fade out fully, and never clip at a box boundary", () => {
  const css = readFileSync(new URL("../src/desktop/styles.css", import.meta.url), "utf8")
  const loader = readFileSync(new URL("../src/desktop/conversation_loading.tsx", import.meta.url), "utf8")
  expect(css).toContain("width: 48px")
  expect(css).toContain("background: #cbd0d7")
  expect(css).toContain("animation: desktop-arrows-up 2.4s linear infinite")
  expect(css).toContain("nth-child(2) { animation-delay: -1.2s; }")
  expect(css).not.toContain("nth-child(3)")
  // The document viewport may clip scrolling; the arrow holder itself must not clip the SVGs.
  expect(css).toMatch(/\.desktop-conversation-loading__arrows\s*\{[^}]*overflow:\s*visible;/)
  expect(css).toContain("0% { transform: translateY(28px); opacity: 0; }")
  expect(css).toContain("65% { transform: translateY(-28px); opacity: 0; }")
  expect(css).toContain("100% { transform: translateY(-28px); opacity: 0; }")
  expect(css).not.toContain("linear-gradient(")
  expect(css).not.toContain("desktop-logo-sweep")
  expect(loader).not.toContain("animationiteration")
  expect(css).toContain("prefers-reduced-motion: reduce")
  expect(css).toContain("__arrow:not(:first-child) { display: none; }")
})

test("initial HTML paints the same SVG loader before React bootstraps", () => {
  const html = readFileSync(new URL("../src/desktop/index.html", import.meta.url), "utf8")
  const css = readFileSync(new URL("../src/desktop/styles.css", import.meta.url), "utf8")
  const runtime = readFileSync(new URL("../src/desktop/runtime.public.tsx", import.meta.url), "utf8")
  expect(html).toContain('id="desktop-startup"')
  expect(html).toContain('aria-label="Đang khởi động Homegrowth Harness"')
  expect(html).toContain("mask-image:url('./homegrowth_harness.svg')")
  expect(html).toContain('class="desktop-conversation-loading__arrows"')
  expect(html.match(/class="desktop-conversation-loading__arrow"/g)).toHaveLength(2)
  expect(html.indexOf('id="desktop-startup"')).toBeLessThan(html.indexOf('id="root"'))
  expect(html.indexOf('id="desktop-startup"')).toBeLessThan(html.indexOf('src="./app.js"'))
  expect(css).toContain('html[data-desktop-ready="true"] .desktop-startup')
  expect(css).toContain('html[data-desktop-startup-error="true"] .desktop-startup')
  expect(runtime).toContain('document.documentElement.dataset.desktopReady = "true"')
  expect(runtime).toContain('document.documentElement.dataset.desktopStartupError = "true"')
  expect(runtime).toContain('loading?.viewId === view.viewId && loading.historyReady')
  expect(runtime).toContain('if (!bootstrap || !view) return <ConversationLoading failure={startupError}/>')
  expect(runtime).not.toContain('if (!startupReady) return <ConversationLoading')
  expect(css).toContain('z-index: 2147483647')
  expect(css).toContain('isolation: isolate')
  // Startup is a separate opaque overlay, not a condition preventing the
  // underlying conversation navigation and ChatContainer from mounting.
  expect(runtime).toContain('setStartupRevealed(true)')
  expect(runtime).toContain('transcriptOverlay={waitingForView && startupRevealed')
  expect(runtime).toContain('<ConversationSplitLayout navigation=')
  expect(runtime).toContain('<ChatContainer key={view.viewId}')
  expect(runtime).toContain('setLoading({ viewId: next.viewId, historyReady: false })')
  expect(runtime).toContain('historyReady: true')
  expect(runtime).not.toContain('sweepComplete')
  expect(runtime).not.toContain('startupSweepComplete')
  expect(runtime).not.toContain('setTimeout(')
})
