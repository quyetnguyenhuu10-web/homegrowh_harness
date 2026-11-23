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

test("unconfirmed failed Send retracts its user and response rows, including late echoes and resync", () => {
  const ui = createState()
  ui.open("conversation", "view")
  ui.optimistic("conversation", { id: "failed", text: "Unconfirmed prompt" })
  const failedRows = [
    { type: "reply" as const, id: "failed-reply", sendId: "failed", content: "Unconfirmed output" },
    { type: "thinking" as const, id: "failed-thinking", sendId: "failed", content: "Unconfirmed reasoning" },
    { type: "tool" as const, id: "failed-retry", sendId: "failed",
      name: "retry", payload: { status: "failed" } },
    { type: "session_duration" as const, id: "failed-duration", sendId: "failed",
      firstAiRowAtMs: 100, sessionEndedAtMs: 200 },
  ]
  const kept = [
    { type: "user" as const, id: "good", inputId: "good", content: "Confirmed prompt" },
    { type: "reply" as const, id: "good-reply", sendId: "good", content: "Confirmed output" },
  ]
  const render = (change: Parameters<typeof ui.receive>[0] & { type: "render" }) => ui.receive(change)
  render({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [...failedRows, ...kept] } })
  const failed = { conversationId: "conversation", sendId: "failed",
    status: "failed" as const, retractUserMessage: true as const }
  ui.receive({ type: "activity", activity: failed })
  const ids = () => ui.current()!.buffer.snapshot().map(row => row.id)
  expect(ids()).toEqual(["good", "good-reply"])

  // EventPort or a paged history response may still echo the earlier rows.
  render({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: failedRows } })
  render({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "update", id: "failed-reply", item: failedRows[0]! } })
  render({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "batch", mutations: [{ type: "clear" },
      { type: "append", items: [...failedRows, ...kept] }] } })
  expect(ids()).toEqual(["good", "good-reply"])

  expect(ui.resync({ conversationId: "conversation", viewId: "view", atTail: true,
    rows: [...failedRows, ...kept], activities: [failed] })).toBe(true)
  expect(ids()).toEqual(["good", "good-reply"])
})

test("resync retracts a failed Send without replacing a page scrolled away from the tail", () => {
  const ui = createState()
  ui.open("conversation", "view")
  const rows = [
    { type: "user" as const, id: "failed-user", inputId: "failed", content: "Unconfirmed" },
    { type: "reply" as const, id: "failed-output", sendId: "failed", content: "Unconfirmed output" },
    { type: "reply" as const, id: "older-output", sendId: "earlier", content: "Historical output" },
  ]
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: rows } })
  expect(ui.resync({ conversationId: "conversation", viewId: "view", atTail: false,
    rows: [], activities: [{ conversationId: "conversation",
      sendId: "failed", status: "failed", retractUserMessage: true }] })).toBe(true)
  expect(ui.current()!.buffer.snapshot().map(row => row.id)).toEqual(["older-output"])
})

test("an ordinary provider failure without retraction proof preserves its response rows", () => {
  const ui = createState()
  ui.open("conversation", "view")
  const reply = { type: "reply" as const, id: "retained", sendId: "model-confirmed",
    content: "Provider started before failing" }
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [reply] } })
  ui.receive({ type: "activity", activity: { conversationId: "conversation",
    sendId: "model-confirmed", status: "failed" } })
  expect(ui.current()!.buffer.snapshot().map(row => row.id)).toEqual(["retained"])
})
