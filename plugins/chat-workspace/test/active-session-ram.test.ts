import { expect, test } from "bun:test"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"

const createState = () => createDesktopUiState({ error, isRenderItem })
import type { ChatRenderItem } from "@hh/desktop-protocol"

const reply = (id: string, content: string): ChatRenderItem => ({ type: "reply", id, content })

test("one UI render buffer routes only the current view and replaces an active Session window", () => {
  const ui = createState()
  ui.receive({ type: "activity", activity: { conversationId: "a", sendId: "native-1",
    status: "running", startedAtMs: 10, prompt: "test" } })
  const first = ui.open("a", "a:view-1")
  const mounted = Array.from({ length: 180 }, (_, i): ChatRenderItem =>
    ({ ...reply("session-" + i, "live"), activeSessionId: "native-1" }))
  ui.receive({ type: "render", conversationId: "a", viewId: first.viewId,
    change: { type: "append", items: mounted } })
  expect(first.buffer.snapshot()).toHaveLength(180)
  const other = ui.open("b", "b:view-1")
  expect(other.buffer).toBe(first.buffer)
  expect(other.buffer.snapshot()).toEqual([])
  ui.receive({ type: "render", conversationId: "a", viewId: first.viewId,
    change: { type: "append", items: [reply("stale", "from inactive view")] } })
  expect(other.buffer.snapshot()).toEqual([])
  ui.receive({ type: "render", conversationId: "b", viewId: other.viewId,
    change: { type: "append", items: [reply("b-row", "other owner")] } })
  const reopened = ui.open("a", "a:view-2")
  expect(reopened.buffer).toBe(first.buffer)
  expect(reopened.buffer.snapshot()).toEqual([])
  const latest = mounted.slice(-2).map((row, i) => ({ ...row,
    content: i === 1 ? "last native update" : "recent native update" }))
  ui.receive({ type: "render", conversationId: "a", viewId: reopened.viewId,
    change: { type: "batch", mutations: [{ type: "clear" },
      { type: "append", items: latest }] } })
  expect(reopened.buffer.snapshot().map(row => row.id)).toEqual(latest.map(row => row.id))
  expect(reopened.buffer.snapshot().at(-1)).toMatchObject({ content: "last native update" })
  ui.receive({ type: "render", conversationId: "a", viewId: first.viewId,
    change: { type: "clear" } })
  expect(reopened.buffer.snapshot()).toHaveLength(2)
  ui.receive({ type: "activity", activity: { conversationId: "a", sendId: "native-1", status: "completed" } })
  expect(ui.activity.isRunning("a")).toBe(false)
  ui.open("b", "b:view-2")
  expect(ui.open("a", "a:view-3").buffer).toBe(first.buffer)
  expect(first.buffer.snapshot()).toEqual([])
})

test("unconfirmed optimistic Send survives view routing and the latest batch confirms only its own row", () => {
  const ui = createState()
  const first = ui.open("a", "a:view-1")
  const retract = ui.optimistic("a", { id: "send", text: "local text" })
  const optimistic = first.buffer.snapshot()[0]
  expect(optimistic?.type).toBe("user")
  if (optimistic?.type !== "user") throw Error("Expected optimistic user row")
  expect(optimistic.timestampMs).toBeNumber()
  expect(Math.abs(Date.now() - optimistic.timestampMs!)).toBeLessThan(5000)
  ui.open("b", "b:view-1")
  const reopened = ui.open("a", "a:view-2")
  expect(reopened.buffer.snapshot()[0]).toBe(optimistic)
  ui.receive({ type: "render", conversationId: "a", viewId: reopened.viewId,
    change: { type: "batch", mutations: [{ type: "clear" }, { type: "append", items: [
      { id: "send", inputId: "send", type: "user", content: "confirmed text", timestampMs: 1793254898675 },
      reply("answer", "ready"),
    ] }] } })
  expect(reopened.buffer.snapshot().map(row => row.id)).toEqual(["send", "answer"])
  expect(reopened.buffer.snapshot()[0]).toMatchObject({ content: "confirmed text", timestampMs: 1793254898675 })
  retract()
  expect(reopened.buffer.snapshot().map(row => row.id)).toEqual(["send", "answer"])
})
