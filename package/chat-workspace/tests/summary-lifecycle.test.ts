import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createDisplayProjectionOwner } from "../../../backend/src/backend/display_projection.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "@hh/desktop-event-dispatcher"
import { error, object, isRenderItem } from "@hh/desktop-protocol"
const { summaryRow, projectHistory, createDisplayProjection, displayPayloadTypes } = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})

const references = [{ type: "desktop_run_id", value: "send" },
  { type: "stream_id", value: "stream-1" }]
const event = (source: string, type: string, timestamp_ms: number,
  data: Record<string, unknown>, row_position = timestamp_ms) =>
  ({ source, type, timestamp_ms, row_position, data, references })

describe("native Summary display lifecycle", () => {
  test("appears running before provider output proof, finishes in the same row", () => {
    const start = event("sessions_v2", "summary_started", 100, {
      phase: "summary", started_at_ms: 100,
    })
    const finish = event("sessions_v2", "summary_finished", 700, {
      phase: "summary", duration_ms: 600,
    })
    const first = summaryRow("owner", "send", start)!
    expect(first).toMatchObject({ id: "summary:owner:send:stream-1",
      payload: { status: "running" }, lifecycle: { status: "running", startedAtMs: 100 } })
    const completed = summaryRow("owner", "send", finish, first)!
    expect(completed).toMatchObject({ id: first.id,
      payload: { status: "completed" },
      lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 700 } })
    // Delayed provider replay is gated on a DIFFERENT model Request's proof.
    // It cannot restart this already completed Summary.
    const delayed = event("provider", "started", 1100, { phase: "summary" })
    expect(summaryRow("owner", "send", delayed, completed)).toBeNull()
    const snapshot = event("provider", "summary_snapshot", 1101, { phase: "summary",
      content: "summary text" })
    expect(summaryRow("owner", "send", snapshot, completed)).toBeNull()
  })

  test("a summary failure terminates its row, never leaving running forever", () => {
    const first = summaryRow("owner", "send",
      event("sessions_v2", "summary_started", 100, { phase: "summary" }))!
    const failed = summaryRow("owner", "send",
      event("sessions_v2", "summary_failed", 200, { phase: "summary" }), first)!
    expect(failed).toMatchObject({ id: first.id, payload: { status: "failed" },
      lifecycle: { status: "failed", finishedAtMs: 200 } })
  })

  test("live and durable projections agree, including late provider replay", async () => {
    const document = JSON.parse(readFileSync(
      new URL("../../../lib/tool-status/tool_status.json", import.meta.url), "utf8"))
    const types = displayPayloadTypes(document)
    for (const type of ["summary_started", "summary_finished", "summary_failed"])
      expect(types).toContain(type)
    const start = event("sessions_v2", "summary_started", 100,
      { phase: "summary", started_at_ms: 100 })
    const finish = event("sessions_v2", "summary_finished", 700,
      { phase: "summary", duration_ms: 600 })
    const replay = event("provider", "started", 1100, { phase: "summary" })
    const snapshot = event("provider", "summary_snapshot", 1101,
      { phase: "summary", content: "summary text" })
    const projection = createDisplayProjection("owner", document, {
      row: async () => null, tool: async () => null,
      terminal: async () => ({ ansiBase64: "", completed: true }),
    })
    await projection.event(start)
    expect(projection.changes().rows[0]?.row).toMatchObject({ payload: { status: "running" } })
    await projection.event(finish)
    await projection.event(replay)
    await projection.event(snapshot)
    expect(projection.changes().rows).toHaveLength(1)
    expect(projection.changes().rows[0]?.row).toMatchObject({ payload: { status: "completed" } })
    const history = projectHistory("owner", [start, finish, replay, snapshot], [], document)
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ id: "summary:owner:send:stream-1",
      payload: { status: "completed" }, lifecycle: { status: "completed" } })
  })
})
