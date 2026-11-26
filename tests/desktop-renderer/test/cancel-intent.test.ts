import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createTestDesktopUiState as createDesktopUiState } from "./support/desktop_state.js"
import { chatRowReactKey } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { ChatContainer } from "./support/composed_chat_container.js"

const row = (owner: string, send: string, command: number) => ({
  type: "tool" as const, name: "cancel", id: `cancel:${owner}:${send}:${command}`,
  payload: { status: "running" as const },
  lifecycle: { status: "running" as const, startedAtMs: Date.now() },
})

test("Cancel click immediately inserts a renderer-only running row and replaces it with the native ID", () => {
  const ui = createDesktopUiState()
  const owner = "owner-1", send = "send-1"
  const selected = ui.open(owner, "view-1")
  const retract = ui.optimisticCancel(owner, send)
  expect(selected.buffer.snapshot().filter(item => item.type === "tool" && item.name === "cancel"))
    .toMatchObject([{ id: `ui-cancel-intent:${owner}:${send}`,
      payload: { status: "running" }, lifecycle: { status: "running" } }])
  const optimisticRow = selected.buffer.snapshot()[0]!
  expect(chatRowReactKey(optimisticRow, optimisticRow.id!))
    .toBe(`cancel-lifecycle:${owner}:${send}`)
  const markup = renderToStaticMarkup(createElement(ChatContainer,
    { selectionCore, renderBuffer: selected.buffer, inputBuffer: { push() {} } }))
  expect(markup).toContain('data-tool-sweep="active"')
  expect(markup).toContain('class="tool-title cancel-tool__text"')
  expect(markup).toContain("Phiên đang dừng")
  // Native rows from another Send must not acknowledge this intent.
  ui.receive({ type: "render", conversationId: owner, viewId: "view-1",
    change: { type: "append", items: [row(owner, "old-send", 3)] } })
  expect(selected.buffer.snapshot().some(item => item.id === `ui-cancel-intent:${owner}:${send}`))
    .toBe(true)
  const mutations: string[] = []
  const unsubscribe = selected.buffer.subscribe(change => mutations.push(change.type))
  ui.receive({ type: "render", conversationId: owner, viewId: "view-1",
    change: { type: "append", items: [row(owner, send, 5)] } })
  unsubscribe()
  expect(mutations).toEqual(["update"])
  expect(selected.buffer.snapshot().filter(item =>
    item.type === "tool" && item.name === "cancel" && item.id?.includes(send)))
    .toMatchObject([{ id: `cancel:${owner}:${send}:5`,
      payload: { status: "running" } }])
  const nativeRow = selected.buffer.snapshot().find(item => item.id === `cancel:${owner}:${send}:5`)!
  expect(chatRowReactKey(nativeRow, nativeRow.id!))
    .toBe(chatRowReactKey(optimisticRow, optimisticRow.id!))
  retract() // A delayed HTTP failure cannot remove an authoritative native row.
  expect(selected.buffer.snapshot().some(item => item.id === `cancel:${owner}:${send}:5`))
    .toBe(true)
})

test("Cancel before native Session registration completes its local running row on Host completion", () => {
  const ui = createDesktopUiState()
  const owner = "owner-2", send = "send-2"
  ui.open(owner, "view-2")
  ui.optimisticCancel(owner, send)
  ui.receive({ type: "activity", activity: { conversationId: owner, sendId: send, status: "completed" } })
  const local = ui.current()?.buffer.snapshot().find(item => item.id === `ui-cancel-intent:${owner}:${send}`)
  expect(local?.type).toBe("tool")
  if (local?.type === "tool") {
    expect(local.payload).toMatchObject({ status: "completed" })
    expect(local.lifecycle?.status).toBe("completed")
  }
  // Renderer-only intent does not masquerade as durable history on reopening.
  expect(ui.open(owner, "another-view").buffer.snapshot().some(item =>
    item.id === `ui-cancel-intent:${owner}:${send}`)).toBe(false)
})
