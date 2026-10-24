import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ConversationSplitLayout } from "../../../package/chat-workspace/src/presentation/navigation/split_layout.public.js"
import { createConversationNavigationState } from "../../../package/chat-workspace/src/presentation/navigation/state.public.js"
import { McpWorkspace } from "../../../package/chat-workspace/src/presentation/panel_mcp/workspace.public.js"
import { HomeRail } from "../../../package/chat-workspace/src/presentation/navigation/home_rail.js"

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8")
const navigation = () => ({ items: [], state: createConversationNavigationState(), requestBuffer: { push() {} } })

test("Host grants a center outlet while Chat Workspace owns its complete inner frame", () => {
  const host = source("../../../host/desktop/src/desktop_preload.public.ts")
  const app = source("../../../package/chat-workspace/src/presentation/navigation/split_layout.public.tsx")
  for (const id of ["hh-host-workspace", "hh-host-panel", "hh-host-workspace-topbar"])
    expect(host).toContain(id)
  expect(app).toContain("createPortal(")
  expect(app).toContain('className="hh-ui hh-chat-layout"')
  expect(app).not.toContain("NavigationSplitBar")
  const rendered = renderToStaticMarkup(createElement(ConversationSplitLayout,
    { navigation: navigation() }, createElement("span", null, "Chat")))
  expect(rendered).toContain("<span>Chat</span>")
  expect(rendered).toContain('class="left-panel-host"')
  expect(rendered).toContain('role="separator"')
})

test("Plugin Home rail can render its content without owning the Host frame", () => {
  const html = renderToStaticMarkup(createElement(HomeRail, { embedded: true, activeView: "home" }))
  expect(html).toContain('class="hh-app-rail__home"')
  expect(html).not.toContain("<nav")
})

test("Workspace owns MCP overlay geometry inside its borrowed center panel", () => {
  const css = source("../../../package/chat-workspace/src/presentation/navigation/split_layout.css")
  expect(css).toContain(".hh-application-view")
  expect(css).toMatch(/\.hh-application-view\s*\{[^}]*z-index:40;/)
  expect(source("../../../host/desktop/src/desktop_shell.css")).not.toContain("hh-application-view")
  const mcp = renderToStaticMarkup(createElement(McpWorkspace, {
    servers: [], requestBuffer: { push() {} },
  }))
  expect(mcp).not.toContain("hh-app-rail")
})

test("MCP hides the still-mounted Home navigation and chat without losing their state", () => {
  const css = source("../../../package/chat-workspace/src/presentation/navigation/split_layout.css")
  expect(css).toMatch(/\[data-application-view="mcp"\]\s*>\s*:is\(\.left-panel-host,\.hh-chat-pane\)\s*\{[^}]*visibility:hidden;[^}]*pointer-events:none;/)
  const html = renderToStaticMarkup(createElement(ConversationSplitLayout, {
    navigation: { ...navigation(), items: [{ kind: "conversation", id: "chat", title: "Home conversation" }] },
    applicationView: { name: "mcp", onHome() {}, content: createElement("span", null, "MCP content") },
  }, createElement("span", null, "Home transcript")))
  expect(html).toContain('data-application-view="mcp"')
  expect(html).toMatch(/class="left-panel-host"[^>]*inert=""[^>]*aria-hidden="true"/)
  expect(html).toMatch(/class="hh-chat-pane"[^>]*inert=""[^>]*aria-hidden="true"/)
  expect(html).toContain("Home conversation")
  expect(html).toContain("Home transcript")
  expect(html).toContain("MCP content")
  const home = renderToStaticMarkup(createElement(ConversationSplitLayout,
    { navigation: navigation() }, createElement("span", null, "Home transcript")))
  expect(home).not.toContain('data-application-view="mcp"')
  expect(home).toContain('class="left-panel-host"')
  expect(home).toContain("Home transcript")
})
