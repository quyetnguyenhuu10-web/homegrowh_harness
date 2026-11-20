import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { createDisplayProjectionOwner, type DisplayEvent } from "../../../backend/src/backend/display_projection.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "@hh/desktop-event-dispatcher"
import { error, object, isRenderItem, type ChatRenderItem } from "@hh/desktop-protocol"

const projection = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
const document: unknown = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))

test("indexed display cache selects native EOF and first-AI marker alongside existing tool and user rows", () => {
  const types = projection.displayPayloadTypes(document)
  for (const type of ["user_message", "first_ai_row_started", "session_finished",
    "session_failed", "cancel_finished", "content_snapshot", "reasoning_snapshot"])
    expect(types).toContain(type)
})

test("incremental projection pairs the first AI row and native end across DB batches without mixing Sends", async () => {
  const start = 1794700000000, owner = "duration-owner", send = "duration-send"
  const cached = new Map<string, ChatRenderItem>()
  const projector = () => projection.createDisplayProjection(owner, document, {
    tool: async () => null,
    row: async id => cached.get(id) ?? null,
    terminal: async () => ({ ansiBase64: "", completed: true }),
  })
  const refs = [{ type: "desktop_run_id", value: send }]
  const evt = (row_position: number, source: string, type: string, timestamp_ms: number,
    data: unknown): DisplayEvent => ({ row_position, source, type, timestamp_ms, references: refs, data })
  const apply = async (values: DisplayEvent[]) => {
    const builder = projector()
    for (const value of values) await builder.event(value)
    for (const item of builder.changes().rows) cached.set(item.id, item.row)
  }
  await apply([evt(1, "host_desktop", "user_message", start - 900,
    { content: "Please run tool", input_id: send })])
  expect(cached.get(send)).toMatchObject({ type: "user", timestampMs: start - 900 })
  await apply([evt(2, "chat_workspace", "first_ai_row_started", start,
    { row_id: "tool-1", row_type: "tool" })])
  expect(cached.get(send)).toMatchObject({ type: "user", firstAiRowAtMs: start })
  expect([...cached.values()].filter(row => row.type === "session_duration")).toHaveLength(0)
  await apply([evt(3, "sessions_v2", "session_finished", start + 3725000, {})])
  const duration = [...cached.values()].find(row => row.type === "session_duration")
  expect(duration).toMatchObject({
    type: "session_duration", sendId: send,
    firstAiRowAtMs: start, sessionEndedAtMs: start + 3725000,
  })
  expect(isRenderItem(duration)).toBe(true)
  expect([...cached.values()].filter(row => row.type === "session_duration")).toHaveLength(1)
  const other = evt(4, "sessions_v2", "session_finished", start + 9999999, {})
  other.references = [{ type: "desktop_run_id", value: "another-send" }]
  await apply([other])
  expect(cached.get(duration!.id!)).toEqual(duration)
})

test("a batched native EOF before the first text receipt still produces one exact row on replay", async () => {
  const owner = "batch-owner", send = "batch-send", start = 1794700000000
  const cached = new Map<string, ChatRenderItem>()
  const refs = [{ type: "desktop_run_id", value: send }]
  const make = (row_position: number, source: string, type: string,
    timestamp_ms: number, data: unknown): DisplayEvent =>
    ({ row_position, source, type, timestamp_ms, references: refs, data })
  const events = [
    make(1, "host_desktop", "user_message", start - 1000,
      { content: "Prompt", input_id: send }),
    make(2, "sessions_v2", "session_finished", start + 9300, {}),
    make(3, "chat_workspace", "first_ai_row_started", start,
      { row_id: "text-first", row_type: "reply" }),
  ]
  for (const event of events) {
    const builder = projection.createDisplayProjection(owner, document, {
      tool: async () => null, row: async id => cached.get(id) ?? null,
      terminal: async () => ({ ansiBase64: "", completed: true }),
    })
    await builder.event(event)
    for (const item of builder.changes().rows) cached.set(item.id, item.row)
  }
  expect([...cached.values()].filter(row => row.type === "session_duration"))
    .toEqual([expect.objectContaining({ type: "session_duration",
      firstAiRowAtMs: start, sessionEndedAtMs: start + 9300 })])
  // Full replay and incremental replay must agree on the stable duration ID.
  const full = projection.projectHistory(owner, events, [], document)
  expect(full.filter(row => row.type === "session_duration")).toEqual(
    [...cached.values()].filter(row => row.type === "session_duration"))
})

test("an intervening user message retains its original loop/Send owner in warm and cold history", async () => {
  const owner = "group-owner", send = "native-parent", inserted = "user-intervention"
  const start = 1796300000000
  const refs = [{ type: "desktop_run_id", value: send }]
  const events: DisplayEvent[] = [
    { row_position: 1, timestamp_ms: start, source: "host_desktop", type: "user_message",
      references: refs, data: { content: "parent", input_id: send } },
    { row_position: 2, timestamp_ms: start + 1000, source: "host_desktop", type: "user_message",
      references: [...refs, { type: "input_id", value: inserted }],
      data: { content: "intervention within parent loop", input_id: inserted } },
  ]
  const cached = new Map<string, ChatRenderItem>()
  const builder = projection.createDisplayProjection(owner, document, {
    tool: async () => null, row: async id => cached.get(id) ?? null,
    terminal: async () => ({ ansiBase64: "", completed: true }),
  })
  for (const event of events) await builder.event(event)
  for (const row of builder.changes().rows) cached.set(row.id, row.row)
  expect(cached.get(send)).toMatchObject({ type: "user", inputId: send })
  expect(cached.get(send)?.sendId).toBe(send)
  expect(cached.get(inserted)).toMatchObject({
    type: "user", inputId: inserted, sendId: send,
  })
  const restored = projection.projectHistory(owner, events, [], document)
  expect(restored.find(row => row.id === inserted)).toMatchObject({
    type: "user", inputId: inserted, sendId: send,
  })
})
