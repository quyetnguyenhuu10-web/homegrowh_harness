import { expect, test } from "bun:test"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"

const createState = () => createDesktopUiState({ error, isRenderItem })

test("optimistic Send and Host echo reconcile one row; only the current view receives latest rows", () => {
  const ui = createState(), current = ui.open("a", "view-a")
  ui.optimistic("a", { id: "send-1", text: "hello" })
  const optimistic = current.buffer.snapshot()[0]
  ui.receive({ type: "render", conversationId: "a", viewId: "view-a", change: { type: "append", items: [
    { id: "send-1", inputId: "send-1", type: "user", content: "hello" },
  ] } })
  expect(optimistic).toMatchObject({ id: "send-1", content: "hello" })
  expect(current.buffer.snapshot()).toMatchObject([{ id: "send-1", content: "hello" }])
  ui.receive({ type: "render", conversationId: "a", viewId: "view-a", change: { type: "batch", mutations: [
    { type: "clear" }, { type: "append", items: [] },
  ] } })
  // A subsequent authoritative latest window replaces the confirmed row.
  expect(current.buffer.snapshot()).toEqual([])
  const other = ui.open("b", "view-b")
  ui.receive({ type: "render", conversationId: "a", viewId: "view-a", change: { type: "append", items: [
    { id: "wrong-owner", type: "reply", content: "wrong" },
  ] } })
  ui.receive({ type: "render", conversationId: "b", viewId: "old-view", change: { type: "clear" } })
  expect(other.buffer.snapshot()).toHaveLength(0)
  ui.receive({ type: "activity", activity: { conversationId: "a", sendId: "send-1", status: "running" } })
  expect(ui.activity.isRunning("a")).toBe(true)
})
