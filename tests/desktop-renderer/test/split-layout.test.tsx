import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ConversationSplitLayout } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import { createConversationNavigationState } from "../../../package/chat-ui-react/src/presentation/navigation/state.public.js"
import { McpWorkspace } from "../../../package/chat-ui-react/src/presentation/panel_mcp/workspace.public.js"
import { HomeRail } from "../../../package/chat-ui-react/src/presentation/navigation/home_rail.js"

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8")
const navigation = () => ({ items: [], state: createConversationNavigationState(), requestBuffer: { push() {} } })

test("Host grants physical workspace panels; Chat Workspace only renders into their outlets", () => {
  const host = source("../../../host/renderer/src/renderer_bootstrap.public.ts")
  const app = source("../../../package/chat-ui-react/src/presentation/navigation/navigation.public.tsx")
  const frameOwner = source("../../../host/renderer/src/workspace_frame.owner.ts")
  for (const id of ["hh-host-workspace", "hh-host-panel", "hh-host-workspace-topbar"])
    expect(host).toContain(id)
  for (const slot of ["rail", "navigation", "chat", "application",
    "applicationNavigation", "applicationMain", "applicationOverlay"])
    expect(frameOwner).toContain(`  ${slot}: "hh-host-workspace-`)
  expect(host).toContain("installWorkspaceFrameOwner")
  expect(host).toContain("...WORKSPACE_FRAME_SLOTS")
  expect(host).toContain('runtimeId: "hh-host-workspace-content"')
  expect(app).toContain("createPortal(")
  expect(app).toContain('createPortal(<NavigationVisibilityContext.Provider value={visible}>')
  expect(app).toContain('{children}')
  expect(app).toContain('</NavigationVisibilityContext.Provider>, target("chat"))')
  expect(app).toContain('createPortal(<HomeRail')
  expect(app).toContain('onWorkspaceFrameChange')
  expect(frameOwner).toContain("hh.ui.navigation.width")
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

test("Host owns MCP physical navigation, main, and overlay panels", () => {
  const css = source("../../../host/renderer/src/workspace_frame.css")
  expect(css).toContain("#hh-host-workspace-app-shell > #hh-host-workspace-app-navigation")
  expect(css).toContain("#hh-host-workspace-app-shell > #hh-host-workspace-app-main")
  expect(css).toContain("#hh-host-workspace-app-shell > #hh-host-workspace-app-overlay")
  expect(source("../../../package/chat-ui-react/src/presentation/panel_mcp/workspace.public.tsx"))
    .toContain("createPortal(navigation, target(hostSlots.navigation))")
  const mcp = renderToStaticMarkup(createElement(McpWorkspace, {
    servers: [], requestBuffer: { push() {} },
  }))
  expect(mcp).not.toContain("hh-app-rail")
})

test("MCP hides the still-mounted Home navigation and chat without losing their state", () => {
  const css = source("../../../package/chat-ui-react/src/presentation/navigation/split_layout.css")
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

test("Host alone paints the rounded frame for open and collapsed navigation", () => {
  const css = source("../../../host/renderer/src/workspace_frame.css")
  expect(css).toContain("#hh-host-workspace-frame > .left-panel-host")
  expect(css).toContain("border-top-left-radius:16px")
  expect(css).toContain('data-navigation-open="false"][data-application-view="home"] > .hh-chat-pane')
  expect(css).toContain("border-left:1px solid var(--hh-frame-border)")
  expect(css).toContain("border-top:1px solid var(--hh-frame-border)")
  expect(source("../../../host/renderer/src/desktop_shell.css"))
    .toContain("--hh-frame-border:#3b3b3b")
  expect(css).toContain("border:0; border-radius:0")
  expect(css).not.toContain("::before")
})
