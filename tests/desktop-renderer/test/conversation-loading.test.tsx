import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { afterAll, beforeAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { ConversationLoading } from "../../../workspace-frontend/src/ui/conversation_loading.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { createChatContextUsageBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { menuItems } from "../../../package/chat-ui-react/src/presentation/chat_container/menu_data.js"
import { DesktopSkeleton } from "../../../package/chat-ui-react/src/presentation/chat_container/skeleton.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

const previousLocale = getLocale()
beforeAll(() => setLocale("en"))
afterAll(() => setLocale(previousLocale))

test("conversation loading renders two continuously staggered vector arrows", () => {
  const html = renderToStaticMarkup(<ConversationLoading/>)
  const svg = readFileSync(new URL("../../../workspace-frontend/src/ui/homegrowth_harness.svg", import.meta.url), "utf8")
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

test("chat header reserves a fixed area and renders the caller-owned conversation title", () => {
  const buffer = createChatRenderBuffer([{ type: "user", id: "row", content: "Tin nhắn cũ" }])
  const render = (conversationTitle: string) => renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
    conversationId="chat-01" conversationTitle={conversationTitle} inputBuffer={{ push() {} }}/>)
  const first = render("Hội thoại đầu tiên")
  const second = render("Tên mới sau khi gửi tin")
  expect(first).toContain('<header class="chat-header"><h1 class="chat-header__title" title="Hội thoại đầu tiên"><span class="chat-header__title-text">Hội thoại đầu tiên</span></h1></header>')
  expect(first.indexOf('class="chat-header"')).toBeLessThan(first.indexOf('class="chat-transcript-region"'))
  expect(second).toContain('title="Tên mới sau khi gửi tin"')
  expect(second).not.toContain("Hội thoại đầu tiên")
  expect(buffer.snapshot()).toHaveLength(1)
  const css = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/styles.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.hh-chat-container \.chat-header \{[^}]*flex: 0 0 52px;/)
  const skeletonCss = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/skeleton.css", import.meta.url), "utf8")
  expect(skeletonCss).toMatch(/\.hh-skeleton-chat-header \{[^}]*flex: 0 0 52px;/)
  const themeCss = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  expect(themeCss).toContain("height: calc(100% - 52px);")
  expect(css).toMatch(/\.hh-chat-container \.chat-header__title\.is-overflowing \{[^}]*mask-image: linear-gradient\(to right,/)
  expect(css).toContain("animation: chat-header-title-reveal var(--chat-header-title-duration, 1200ms) linear 1 forwards;")
  const skeleton = renderToStaticMarkup(<DesktopSkeleton/>)
  expect(skeleton).toContain('class="hh-skeleton-chat-header"')
})

test("selecting a conversation covers only the transcript while the composer remains visible", () => {
  const buffer = createChatRenderBuffer([{ type: "user", id: "loaded", content: "History behind loader" }])
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
    inputBuffer={{ push() {} }} transcriptOverlay={<ConversationLoading/>}/>)
  const css = readFileSync(new URL("../../../workspace-frontend/src/ui/styles.css", import.meta.url), "utf8")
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

test("independent loading phases retain real rows and the mounted composer", () => {
  const renderBuffer = createChatRenderBuffer([{ id: "history", type: "reply", content: "Existing content" }])
  const usage = createChatContextUsageBuffer({ used: null, limit: 8000 })
  const models = [{ model_id: "a", name: "Model A", provider: "fixture", reasoning_efforts: [] }]
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={renderBuffer}
    inputBuffer={{ push() {} }} canSend={false} composerSelectionKey="pending"
    composerItems={menuItems({ models, activeModelId: "a", contextUsageBuffer: usage })}
    transcriptLoading composerLoading/>)
  expect(html).toContain("Existing content")
  expect(html).not.toContain('class="hh-skeleton hh-transcript-skeleton"')
  expect(html).toContain('class="composer-area" aria-busy="true"')
  expect(html).toContain('class="composer-shell chat-composer"')
  expect(html).not.toContain('class="hh-skeleton hh-composer-skeleton"')
  expect(html).toContain('aria-label="Message" disabled=""')
  expect(html).toContain('title="Model A" disabled=""')
  expect(html).toContain('disabled="" aria-label="Send message"')
  expect(renderBuffer.snapshot()).toHaveLength(1)

  const pending = createChatRenderBuffer()
  const placeholder = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={pending}
    inputBuffer={{ push() {} }} transcriptLoading composerLoading/>)
  expect(placeholder).toContain('aria-label="Đang tải tin nhắn"')
  expect(placeholder).toContain('class="hh-transcript-spinner"')
  expect(placeholder).not.toContain('class="hh-skeleton-user"')
  expect(placeholder).toContain('aria-label="Message" disabled=""')
  expect(placeholder).not.toContain('class="hh-skeleton hh-composer-skeleton"')
  expect(placeholder).not.toContain("Where should we begin?")
  expect(placeholder).not.toContain("data-row-id=")
  expect(pending.snapshot()).toHaveLength(0)
})

test("the actual composer stays visible and all controls are locked until restoration completes", () => {
  const props = {
    renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push() {} },
    canCancel: true,
    composerItems: [
      { kind: "model" as const, id: "model_id", label: "Model", models: [
        { model_id: "a", name: "Model A", provider: "fixture" },
      ] },
      { id: "filesystem_mode", label: "Tệp", placement: "permission" as const,
        options: [{ value: "workspace_rw_deny", label: "Workspace" }] },
    ],
    addPanelItems: [{ id: "attachment", label: "Thêm tệp", icon: "plus" as const }],
    onAddPanelSelect() {},
  }
  const loading = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} {...props} composerLoading transcriptLoading/>)
  const ready = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} {...props}/>)
  expect(loading).toContain('class="composer-shell chat-composer"')
  expect(loading).not.toContain('class="hh-skeleton hh-composer-skeleton"')
  expect(loading).toMatch(/<textarea[^>]*disabled=""/)
  for (const name of ["chat-composer__add", "chat-composer__sandbox", "chat-composer__model",
    "chat-composer__cancel"]) {
    expect(loading).toMatch(new RegExp(`class="${name}"[^>]*disabled=""`))
    expect(ready).not.toMatch(new RegExp(`class="${name}"[^>]*disabled=""`))
  }
  expect(ready).not.toMatch(/<textarea[^>]*disabled=""/)
  expect(loading).toContain('class="hh-transcript-spinner"')
  expect(ready).not.toContain('class="hh-transcript-spinner"')
})

test("small arrows overlap briefly, fade out fully, and never clip at a box boundary", () => {
  const css = readFileSync(new URL("../../../workspace-frontend/src/ui/styles.css", import.meta.url), "utf8")
  const loader = readFileSync(new URL("../../../workspace-frontend/src/ui/conversation_loading.tsx", import.meta.url), "utf8")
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

test("the initial HTML and React fallback share a noninteractive skeleton", () => {
  const template = readFileSync(new URL("../../../workspace-frontend/src/ui/index.html", import.meta.url), "utf8")
  const build = readFileSync(new URL("../../../plugins/chat-workspace/scripts/build-desktop.ts", import.meta.url), "utf8")
  const css = readFileSync(new URL("../../../workspace-frontend/src/ui/styles.css", import.meta.url), "utf8")
  const skeleton = renderToStaticMarkup(<DesktopSkeleton/>)
  expect(template).toContain('id="desktop-startup"')
  expect(template).toContain("<!--desktop-skeleton-->")
  expect(build).toContain("renderToStaticMarkup(createElement(DesktopSkeleton))")
  expect(skeleton).toContain('class="hh-skeleton hh-navigation-skeleton"')
  expect(skeleton).toContain('aria-label="Đang tải tin nhắn"')
  expect(skeleton).toContain('aria-label="Đang tải ô soạn tin"')
  expect(skeleton).not.toContain("<textarea")
  expect(skeleton).not.toContain("<button")
  expect(skeleton).not.toContain("data-row-id=")
  expect(css).toContain('html[data-desktop-shell-ready="true"] .desktop-startup')
  const hostCss = readFileSync(new URL("../../../host/renderer/src/desktop_shell.css", import.meta.url), "utf8")
  expect(hostCss).toContain('body > #root')
})

test("chat topbar divider exists on the initial skeleton, React fallback and live chat", () => {
  const css = readFileSync(new URL("../../../workspace-frontend/src/ui/styles.css", import.meta.url), "utf8")
  const skeleton = renderToStaticMarkup(<DesktopSkeleton/>)
  expect(skeleton).toContain('class="hh-startup-skeleton"')
  expect(skeleton).toContain('class="hh-chat-skeleton"')
  expect(css).toMatch(/\.desktop-startup \.hh-startup-skeleton > \.hh-chat-skeleton,\s*\.hh-chat-layout > \.hh-chat-pane > \.hh-chat-skeleton,\s*\.hh-chat-layout > \.hh-chat-pane > \.hh-chat-container\s*\{[^}]*border-top:\s*1px solid #262626/)
})

test("chat skeleton background matches the live Chat Container background", () => {
  const theme = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  const skeletonCss = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/skeleton.css", import.meta.url), "utf8")
  expect(theme).toMatch(/\.hh-chat-container\s*\{[^}]*--md-conversation-bg:\s*#101010/)
  expect(skeletonCss).toMatch(/\.hh-chat-skeleton\s*\{[^}]*background:\s*#101010/)
})
