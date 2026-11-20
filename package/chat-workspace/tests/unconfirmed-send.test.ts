import { expect, test } from "bun:test"
import { createDesktopUiState } from "../src/ui/state.public.js"
import { error, isRenderItem } from "../src/protocol.public.js"
const createState = () => createDesktopUiState({ error, isRenderItem })

test("activity completion and a subsequent history resync cannot silently erase an unconfirmed user Send", () => {
  const ui = createState()
  ui.open("conversation", "view")
  ui.optimistic("conversation", { id: "send-id", text: "Tin chưa được backend xác nhận" })
  const completed = { conversationId: "conversation", sendId: "send-id", status: "failed" as const }
  ui.receive({ type: "activity", activity: completed })
  expect(ui.current()?.buffer.snapshot().some(row => row.type === "user"
    && row.inputId === "send-id")).toBe(true)
  expect(ui.resync({ conversationId: "conversation", viewId: "view", atTail: true,
    rows: [], activities: [completed], status: "", conversations: [] })).toBe(true)
  expect(ui.current()?.buffer.snapshot().some(row => row.type === "user"
    && row.inputId === "send-id")).toBe(true)
  ui.open("conversation", "next-view")
  expect(ui.current()?.buffer.snapshot().some(row => row.type === "user"
    && row.inputId === "send-id")).toBe(true)
})

test("an unsaved 09:16 Send stays before a confirmed 09:18 Send and its assistant reply", () => {
  const ui = createState()
  ui.open("conversation", "view")
  ui.optimistic("conversation", { id: "unsaved-0916", text: "Bỏ làm mới khỏi header" })
  const local = ui.current()!.buffer.snapshot().find(row => row.id === "unsaved-0916")!
  if (local.type !== "user" || local.timestampMs === undefined) throw Error("Missing optimistic timestamp")
  const latest = [
    { type: "user" as const, id: "confirmed-0918", inputId: "confirmed-0918",
      content: "Đừng bỏ chữ đang tải, dùng spinner", timestampMs: local.timestampMs + 120000 },
    { type: "reply" as const, id: "assistant-0918", content: "Đã sửa spinner" },
  ]
  const activity = { conversationId: "conversation", sendId: "unsaved-0916", status: "failed" as const }
  ui.receive({ type: "activity", activity })
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "batch", mutations: [{ type: "clear" }, { type: "append", items: latest }] } })
  const ids = () => ui.current()!.buffer.snapshot().map(row => row.id)
  expect(ids()).toEqual(["unsaved-0916", "confirmed-0918", "assistant-0918"])

  expect(ui.resync({ conversationId: "conversation", viewId: "view", atTail: true,
    rows: latest, activities: [activity], status: "", conversations: [] })).toBe(true)
  expect(ids()).toEqual(["unsaved-0916", "confirmed-0918", "assistant-0918"])
  // A second resync must not create another user bubble or move it to the end.
  ui.resync({ conversationId: "conversation", viewId: "view", atTail: true,
    rows: latest, activities: [activity], status: "", conversations: [] })
  expect(ids()).toEqual(["unsaved-0916", "confirmed-0918", "assistant-0918"])
})

test("failed pre-ACK retry retracts its optimistic row without losing later confirmed history", () => {
  const ui = createState()
  ui.open("conversation", "view")
  const retract = ui.optimistic("conversation", { id: "preflight-failed", text: "Chưa gửi tới model" })
  const confirmed = { type: "user" as const, id: "confirmed", inputId: "confirmed",
    content: "Đã gửi", timestampMs: Date.now() + 2000 }
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "batch", mutations: [{ type: "clear" }, { type: "append", items: [confirmed] }] } })
  expect(ui.current()!.buffer.snapshot().map(row => row.id)).toEqual(["preflight-failed", "confirmed"])
  retract()
  expect(ui.current()!.buffer.snapshot().map(row => row.id)).toEqual(["confirmed"])
  ui.resync({ conversationId: "conversation", viewId: "view", atTail: true,
    rows: [confirmed], activities: [], status: "", conversations: [] })
  expect(ui.current()!.buffer.snapshot().map(row => row.id)).toEqual(["confirmed"])
})
