import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createTranscript, textRowId } from "../../../backend/src/backend/transcript.js"
import { createTokenDeltaParser } from "@hh/parse-token"
import { createTextTranscript } from "@hh/conversation-timeline/transcript"
import { error, object } from "@hh/desktop-protocol"
import { projectHistory } from "../../../backend/src/backend/display_projection.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import { createHistoryPaging, MAX_RENDER_ROWS } from "../../../backend/src/backend/paging.js"
import type { SessionEvent } from "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/index.js"

const tokenDocument: unknown = JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8"))
const toolDocument: unknown = JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const event = (type: string, data: unknown, sequence = 0): SessionEvent => ({ kind: "event", source: "provider", type,
  sequence, timestamp_ms: 1, level: 2, references: [{ type: "stream_id", value: "1" }, { type: "desktop_run_id", value: "send" }], data })

test("parse-token streams immediately with exactly the ID reconstructed from the DB snapshot", () => {
  const transcript = createTranscript({
    parser: createTokenDeltaParser(tokenDocument),
    accumulator: createTextTranscript({ rowId: input =>
      textRowId(input.conversationId, input.sendId, input.streamId, input.channel) }),
    error, object,
  })
  const profile = { vendor: "openai", endpoint: "responses" }
  const first = transcript.consume("a", "send", event("data", { phase: "request", delta_sequence: 0,
    raw: JSON.stringify({ type: "response.output_text.delta", delta: "xin ", output_index: 0 }) }), profile)[0]
  const next = transcript.consume("a", "send", event("data", { phase: "request", delta_sequence: 1,
    raw: JSON.stringify({ type: "response.output_text.delta", delta: "chào\n", output_index: 0 }) }), profile)[0]
  const snapshot = event("content_snapshot", { phase: "request", content: "xin chào\n" }, 2)
  const durable = projectHistory("a", [snapshot], [], toolDocument)[0]
  expect(first?.id).toBe(textRowId("a", "send", "1", "content"))
  expect(next?.id).toBe(first?.id)
  expect(durable?.id).toBe(first?.id)
  expect(next).toMatchObject({ content: "xin chào\n" })
  expect(textRowId("b", "send", "1", "content")).not.toBe(first?.id)
  expect(textRowId("a", "other-send", "1", "content")).not.toBe(first?.id)
})
test("optimistic Send and Host echo reconcile one row; only the current view receives latest rows", () => {
  const ui = createDesktopUiState(), current = ui.open("a", "view-a")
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
test("bidirectional history pages stay bounded and settle empty endpoints without duplicate rows", async () => {
  const history: ChatRenderItem[] = Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}`, type: "reply", content: String(i) }))
  const paging = createHistoryPaging(async () => history)
  const ui = createDesktopUiState(), current = ui.open("a", "v")
  const deliver = (change: Awaited<ReturnType<typeof paging.open>>) => ui.receive({ type: "render", conversationId: "a", viewId: "v", change })
  deliver(await paging.open())
  let requestId = 1
  for (const direction of ["older", "newer"] as const) for (let i = 0; i < 12; i++) {
    deliver(await paging.page({ type: "page", direction, requestId: requestId++ }))
    const rows = current.buffer.snapshot()
    expect(rows.length).toBeLessThanOrEqual(MAX_RENDER_ROWS)
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length)
    const first = history.findIndex(item => item.id === rows[0]?.id)
    expect(rows.map(row => row.id)).toEqual(history.slice(first, first + rows.length).map(row => row.id))
  }
  expect(current.buffer.snapshot().at(-1)?.id).toBe("r999")
})

test("an older-page read at the tail keeps accepting live rows that arrive during the read", async () => {
  const history: ChatRenderItem[] = [
    { id: "user", type: "user", content: "hello" },
    { id: "thinking", type: "thinking", content: "working" },
  ]
  let release!: () => void, reading = false
  const gate = new Promise<void>(done => { release = done })
  const paging = createHistoryPaging(async () => { if (reading) await gate; return history.slice() })
  const ui = createDesktopUiState(), current = ui.open("a", "v")
  const deliver = (change: Awaited<ReturnType<typeof paging.open>>) => ui.receive({ type: "render", conversationId: "a", viewId: "v", change })
  deliver(await paging.open())
  const first = current.buffer.snapshot()[0]
  reading = true
  const pending = paging.page({ type: "page", direction: "older", requestId: 1 })
  const reply: ChatRenderItem = { id: "new-live-row", type: "reply", content: "live output" }
  history.push(reply)
  release()
  deliver(await pending)
  expect(paging.atTail()).toBe(true)
  // Host replays presentation events buffered while the page was loading.
  if (paging.atTail()) { paging.live(reply); deliver({ type: "append", items: [reply] }) }
  expect(current.buffer.snapshot().map(row => row.id)).toEqual(["user", "thinking", "new-live-row"])
  expect(current.buffer.snapshot()[0]).toBe(first)
})
