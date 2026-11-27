import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ConversationSplitLayout } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import { createConversationNavigationState } from "../../../package/chat-ui-react/src/presentation/navigation/state.public.js"

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

test("default Workspace has a separate HTTP frontend and no extension descriptor", () => {
  expect(source("../../../workspace-frontend/server.mjs")).toContain("chat-container.html")
  expect(source("../../../workspace-frontend/server.mjs")).toContain("navigation.html")
})

test("Chat Workspace owns its navigation and splitter inside the borrowed center panel", () => {
  const html = renderToStaticMarkup(createElement(ConversationSplitLayout, {
    navigation: { items: [{ kind: "conversation", id: "chat", title: "Plugin navigation" }],
      state: createConversationNavigationState(), requestBuffer: { push() {} } },
  }, createElement("div", { "data-owned-chat": true }, "Chat")))
  expect(html).toContain("Plugin navigation")
  expect(html).toContain('role="separator"')
  expect(html).toContain('class="hh-chat-pane"')
  const host = source("../../../host/renderer/src/renderer_bootstrap.public.ts")
  expect(host).toContain('id="hh-host-workspace"')
  expect(host).not.toContain('id="hh-host-navigation"')
  expect(host).not.toContain('id="hh-host-navigation-split"')
  expect(source("../../../host/renderer/src/host_panel_layout.owner.ts")).not.toContain("navPreference")
})

test("workspace owns the navigation toggle and only borrows a Host topbar outlet", () => {
  const host = source("../../../host/renderer/src/navigation_history.owner.ts")
  expect(host).not.toContain("navigationButton")
  expect(host).not.toContain("navigation.toggle()")
  const adapter = source("../../../workspace-frontend/src/ui/embedded.ts")
  expect(adapter).toContain("hostViewRegistry.register(")
  expect(adapter).toContain("slotIds")
  expect(adapter).not.toContain('from "react"')
})
