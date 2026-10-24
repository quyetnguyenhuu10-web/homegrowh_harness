import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "../../../package/chat-workspace/src/presentation/chat_container/container.public.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/presentation/chat_container/buffers.js"
import type { ChatRenderItem, WorkspaceAccessApprovalView } from "../../../package/chat-workspace/src/presentation/chat_container/types.js"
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
    await import("../src/production_web/bridge.js")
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
      renderToStaticMarkup(<ChatContainer renderBuffer={createChatRenderBuffer(rows)}
        inputBuffer={{ push() {} }} pendingWorkspaceAccess={pending}
        activeSession={startup.activeSends.find(send =>
          pending.some(approval => approval.sendId === send.sendId)) ?? null}/>)
    const markup = html(initialRows, startup.pendingWorkspaceAccess)
    const accessPosition = markup.indexOf('data-panel="approval"')
    const todoPosition = markup.indexOf('data-panel="todo"')
    const composerPosition = markup.indexOf('class="composer-shell chat-composer"')
    expect(todoPosition).toBeGreaterThan(-1)
    expect(accessPosition).toBeGreaterThan(todoPosition)
    expect(composerPosition).toBeGreaterThan(accessPosition)
    expect(markup.match(/class="composer-tool-pill__item"/g)).toHaveLength(2)
    expect(markup).toContain('class="composer-session-bar"')
    expect(markup).toContain(startup.activeSends[0]!.prompt)
    expect(markup).not.toContain('class="todo-write-popup"')
    expect(markup).not.toContain('class="workspace-access-prompt"')

    const approved = await desktop.request({ method: "workspace_access_decision",
      conversationId: "sandbox", requestId: startup.pendingWorkspaceAccess[0]!.requestId, allow: true })
    expect(approved.error).toBeNull()
    const nextRows = await snapshot()
    const after = html(nextRows, [])
    expect(after).not.toContain('class="workspace-access-prompt"')
    expect(after).not.toContain('class="composer-session-bar"')
    expect(after).not.toContain('data-panel="todo"')
    expect(after).not.toContain('data-panel="approval"')
  } finally {
    restore("window", priorWindow)
    restore("document", priorDocument)
  }
})
