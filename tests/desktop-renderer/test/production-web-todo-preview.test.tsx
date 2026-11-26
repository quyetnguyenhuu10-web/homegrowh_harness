import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import type { ChatRenderItem, WorkspaceAccessApprovalView } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"
import type { DesktopBridge } from "../../../package/desktop_protocol/src/protocol.public.js"

test("3094 production preview exposes separate Todo and approval controls", async () => {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const priorDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const restore = (name: "window" | "document", descriptor?: PropertyDescriptor) => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
  try {
    const fakeWindow = { location: { search: "?preview=sandbox" } }
    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow })
    Object.defineProperty(globalThis, "document", {
      configurable: true, value: { addEventListener() {} },
    })
    await import("../../../plugins/chat-workspace/src/production_web/bridge.js")
    const desktop = (fakeWindow as typeof fakeWindow & { desktop: DesktopBridge }).desktop
    const bootstrap = await desktop.request({ method: "bootstrap" })
    expect(bootstrap.error).toBeNull()
    const startup = bootstrap.value as { selectedId: string; pendingWorkspaceAccess: WorkspaceAccessApprovalView[];
      activeSends: { sendId: string; startedAtMs: number; prompt: string }[] }
    expect(startup.selectedId).toBe("sandbox")
    expect(startup.pendingWorkspaceAccess).toHaveLength(1)
    expect(startup.activeSends).toHaveLength(1)
    const snapshot = async () => {
      const response = await desktop.request({ method: "resync", conversationId: "sandbox", viewId: "todo-preview" })
      expect(response.error).toBeNull()
      return (response.value as { rows: ChatRenderItem[] }).rows
    }
    const initialRows = await snapshot()
    const todo = initialRows.find(row => row.type === "tool" && row.name === "todowrite")
    const permission = initialRows.find(row => row.type === "tool" && row.name === "RequestWorkspaceAccess")
    expect(todo).toBeDefined()
    expect(permission).toBeDefined()
    expect(todo?.type === "tool" && todo.name === "todowrite" && todo.payload.todos.map(task => task.status))
      .toEqual(["completed", "in_progress", "pending"])
    expect(permission?.type === "tool" && permission.callId)
      .toBe(startup.pendingWorkspaceAccess[0]?.toolCallId)

    const html = (rows: ChatRenderItem[], pending: WorkspaceAccessApprovalView[]) =>
      renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={createChatRenderBuffer(rows)}
        inputBuffer={{ push() {} }} pendingWorkspaceAccess={pending}
        activeSession={startup.activeSends.find(send =>
          pending.some(approval => approval.sendId === send.sendId)) ?? null}/>)
    const markup = html(initialRows, startup.pendingWorkspaceAccess)
    const accessPosition = markup.indexOf('data-panel="approval"')
    const todoPosition = markup.indexOf('data-panel="todo"')
    const composerPosition = markup.indexOf('class="composer-shell chat-composer"')
    expect(todoPosition).toBeGreaterThan(-1)
    expect(accessPosition).toBeGreaterThan(todoPosition)
    expect(todoPosition).toBeLessThan(composerPosition)
    expect(markup.match(/class="composer-tool-pill__item"/g)).toHaveLength(4)
    expect(markup).not.toContain('class="composer-session-bar"')
    expect(markup).not.toContain('class="todo-write-popup"')
    expect(markup).not.toContain('class="workspace-access-prompt"')

    const approved = await desktop.request({ method: "workspace_access_decision",
      conversationId: "sandbox", requestId: startup.pendingWorkspaceAccess[0]!.requestId, allow: true })
    expect(approved.error).toBeNull()
    const nextRows = await snapshot()
    const after = html(nextRows, [])
    expect(after).not.toContain('class="workspace-access-prompt"')
    expect(after).not.toContain('class="composer-session-bar"')
    expect(after).not.toContain('class="composer-tool-tray__bar"')
    expect(after).not.toContain('data-panel="todo"')
    expect(after).toContain('class="composer-shell chat-composer"')
  } finally {
    restore("window", priorWindow)
    restore("document", priorDocument)
  }
})

test("production and web demo both place the pill popup below permission, add and model menus", () => {
  const tray = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/composer_tool_tray.css", import.meta.url), "utf8")
  const primary = tray.match(/\.hh-chat-container \.chat-composer-main\s*\{([^}]+)\}/)?.[1]
  const pills = tray.match(/\.hh-chat-container \.composer-tool-tray\s*\{([^}]+)\}/)?.[1]
  expect(primary).toMatch(/position:\s*relative;/)
  expect(primary).toMatch(/z-index:\s*50;/)
  expect(pills).toMatch(/z-index:\s*40;/)
  expect(tray).toContain(".composer-tool-tray__popup")
  const preview = readFileSync(new URL("../../../plugins/chat-workspace/src/production_web/controls.css", import.meta.url), "utf8")
  expect(preview).not.toContain(".chat-composer-main")
})

test("production permission and image attachment panels share the composer surface", () => {
  const permissionProduction = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/composer.css", import.meta.url), "utf8")
  const addProduction = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/composer_add_panel.css", import.meta.url), "utf8")
  const theme = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/theme.css", import.meta.url), "utf8")
  expect(theme).toContain("--md-composer: #2a2a2a;")
  expect(permissionProduction).toMatch(/\.hh-chat-container \.composer-popover\.composer-popover--access\s*\{[^}]*background:\s*#2a2a2a;/)
  expect(addProduction).toMatch(/\.hh-chat-container \.composer-add-panel\s*\{[^}]*background:\s*#2a2a2a;/)
})
