import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { createSessionEventQueue } from "@hh/root-session-persistence"
import { createToolPresentationDispatcher } from "../../package/chat-workspace/internal/tool_presentation/src/dispatcher.public.js"
import { createFirstAiRowClock, firstAiRowDuration } from "../src/backend/first_ai_row.shared_leaf.js"

const ms = 1794700000000
const event = (send: string, source: string, type: string, at: number | string,
  data: unknown = {}) => ({
  source, type, timestamp_ms: at,
  references: [{ type: "desktop_run_id", value: send }], data,
})

test("first AI row marks exactly once across reasoning, reply, tool and images for the same Send", () => {
  const durable: ReturnType<typeof event>[] = []
  const clock = createFirstAiRowClock(row => durable.push(event(row.sendId, "chat_workspace",
    "first_ai_row_started", row.timestampMs, { row_id: row.rowId, row_type: row.rowType })))
  expect(clock.mark({ conversationId: "chat", sendId: "a", rowId: "thinking-a",
    rowType: "thinking", timestampMs: ms })).toBe(true)
  expect(clock.mark({ conversationId: "chat", sendId: "a", rowId: "reply-a",
    rowType: "reply", timestampMs: ms + 1500 })).toBe(false)
  expect(clock.mark({ conversationId: "chat", sendId: "a", rowId: "tool-a",
    rowType: "tool", timestampMs: ms + 2000 })).toBe(false)
  expect(clock.mark({ conversationId: "chat", sendId: "a", rowId: "image-a",
    rowType: "generated_image", timestampMs: ms + 3000 })).toBe(false)
  expect(durable).toHaveLength(1)
  expect(durable[0]).toMatchObject({ source: "chat_workspace", type: "first_ai_row_started",
    timestamp_ms: ms, data: { row_id: "thinking-a", row_type: "thinking" } })
  expect(clock.mark({ conversationId: "chat", sendId: "b", rowId: "tool-b",
    rowType: "tool", timestampMs: ms + 100 })).toBe(true)
  expect(durable).toHaveLength(2)
  clock.release("chat", "a")
  expect(clock.mark({ conversationId: "chat", sendId: "a", rowId: "reply-a2",
    rowType: "reply", timestampMs: ms + 4000 })).toBe(true)
})

test("first AI row clock does not consume a Send on invalid timestamp or persistence failure", () => {
  const clock = createFirstAiRowClock(() => { throw Error("DB queue unavailable") })
  expect(() => clock.mark({ conversationId: "chat", sendId: "a", rowId: "r",
    rowType: "reply", timestampMs: Number.NaN })).toThrow()
  expect(() => clock.mark({ conversationId: "chat", sendId: "a", rowId: "r",
    rowType: "reply", timestampMs: ms })).toThrow("DB queue unavailable")
  expect(() => clock.mark({ conversationId: "chat", sendId: "a", rowId: "r",
    rowType: "reply", timestampMs: ms })).toThrow("DB queue unavailable")
})

test("duration uses the first row's persisted source time and paired native end, not snapshots or UI time", () => {
  const events = [
    event("send-A", "sessions_v2", "model_response_started", ms - 200),
    event("send-B", "chat_workspace", "first_ai_row_started", ms - 5000,
      { row_id: "other", row_type: "reply" }),
    event("send-A", "chat_workspace", "first_ai_row_started", String(ms),
      { row_id: "reasoning-0", row_type: "thinking" }),
    event("send-A", "provider", "content_snapshot", ms + 2400),
    event("send-B", "sessions_v2", "session_finished", ms + 100),
    event("send-A", "sessions_v2", "session_finished", ms + 8100),
  ]
  expect(firstAiRowDuration(events, "send-A")).toEqual({
    rowId: "reasoning-0", rowType: "thinking",
    firstAiRowAtMs: ms, sessionEndedAtMs: ms + 8100,
    durationMs: 8100, endingEvent: "session_finished",
  })
  expect(firstAiRowDuration(events.slice(0, -1), "send-A")).toBeNull()
  expect(firstAiRowDuration([event("send-A", "sessions_v2", "session_finished", ms + 8100)], "send-A"))
    .toBeNull()
  expect(firstAiRowDuration([
    event("send-A", "chat_workspace", "first_ai_row_started", ms,
      { row_id: "r", row_type: "reply" }),
    event("send-A", "sessions_v2", "cancel_finished", ms + 600),
  ], "send-A")?.durationMs).toBe(600)
})

test("SQLite restart restores first AI row timestamp and native finish without replaying SSE deltas", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-first-ai-row-"))
  const file = "duration.db"
  const database = createConversationStore()
  let sequence = 0n
  const wire = (send: string, source: string, type: string, time: number,
    data: unknown = {}) => ({
    kind: "event", sequence: ++sequence, timestamp_ms: BigInt(time),
    source, type, level: 2,
    references: [{ type: "desktop_run_id", value: send }], data,
  })
  const events = [
    wire("send-A", "sessions_v2", "model_response_started", ms - 800),
    wire("send-A", "chat_workspace", "first_ai_row_started", ms,
      { row_id: "thinking-A", row_type: "thinking" }),
    wire("send-B", "chat_workspace", "first_ai_row_started", ms + 300,
      { row_id: "reply-B", row_type: "reply" }),
    // Persist only the first-row receipt and native lifecycle, not the
    // provider's transient SSE deltas or an invented cumulative snapshot.
    wire("send-A", "sessions_v2", "request_finished", ms + 2000),
    wire("send-A", "sessions_v2", "session_finished", ms + 12000),
    wire("send-B", "sessions_v2", "session_failed", ms + 15000),
  ]
  try {
    const saved = await database.invoke("append_batch", { directory, file, events })
    expect(saved.error).toBeNull()
    const restored = await database.invoke("read_all", { directory, file })
    expect(restored.error).toBeNull()
    if (!Array.isArray(restored.value)) throw Error("Expected restored native events")
    const rows = restored.value as typeof events
    expect(rows.filter(row => row.type === "first_ai_row_started")).toHaveLength(2)
    expect(firstAiRowDuration(rows, "send-A")).toEqual({
      rowId: "thinking-A", rowType: "thinking", firstAiRowAtMs: ms,
      sessionEndedAtMs: ms + 12000, durationMs: 12000,
      endingEvent: "session_finished",
    })
    expect(firstAiRowDuration(rows, "send-B")).toEqual({
      rowId: "reply-B", rowType: "reply", firstAiRowAtMs: ms + 300,
      sessionEndedAtMs: ms + 15000, durationMs: 14700,
      endingEvent: "session_failed",
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the first native tool row captures its native timestamp without preceding the tool snapshot in the durable queue", async () => {
  const document: unknown = JSON.parse(await readFile(
    new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const markerEvents: ReturnType<typeof wireEvent>[] = []
  const clock = createFirstAiRowClock(start => markerEvents.push(wireEvent(
    "chat_workspace", "first_ai_row_started", 100n, start.timestampMs,
    { row_id: start.rowId, row_type: start.rowType },
  )))
  let nativeRows = 0
  const dispatcher = createToolPresentationDispatcher({
    document,
    ui: {
      bufferFor: () => ({ snapshot: () => [], update: () => undefined }),
      onToolReady: (owner, row) => {
        nativeRows++
        clock.mark({
          conversationId: owner, sendId: row.sendId ?? "",
          rowId: row.id, rowType: "tool", timestampMs: row.lifecycle.startedAtMs,
        })
      },
    },
  })
  const queue = createSessionEventQueue()
  const projection = dispatcher.sessionBuffer("owner", "send")
  const proof = wireEvent("sessions_v2", "model_response_started", 1n, ms - 100,
    { turn_id: 1, proof: "token_or_tool_call" })
  const snapshot = wireEvent("sessions_v2", "tool_snapshot", 2n, ms, {
    turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id: "call-read", function: { name: "read",
      arguments: JSON.stringify({ paths: ["README.md"] }) } },
  })
  queue.push(proof, snapshot)
  projection.push(proof, snapshot)
  expect(nativeRows).toBe(1)
  expect(markerEvents).toHaveLength(1)
  expect(markerEvents[0]?.timestamp_ms).toBe(ms)
  expect(markerEvents[0]?.data).toMatchObject({ row_type: "tool" })
  // Host appends pending metadata after the parent buffer.push completes;
  // nested insertion before its causal snapshot would corrupt event order.
  queue.push(...markerEvents)
  const persisted = queue.readBatch().events as ReturnType<typeof wireEvent>[]
  expect(persisted.map(entry => entry.type)).toEqual([
    "model_response_started", "tool_snapshot", "first_ai_row_started",
  ])
})

function wireEvent(source: string, type: string, sequence: bigint, timestamp_ms: number,
  data: unknown) {
  return {
    kind: "event", source, type, sequence, timestamp_ms, data,
    references: [{ type: "desktop_run_id", value: "send" }], level: 2,
  }
}
