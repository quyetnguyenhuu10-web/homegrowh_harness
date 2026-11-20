import { isTextAppearance } from "@hh/desktop-protocol"
import { is_hh_error } from "@hh/error-contract"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSendOutcome } from "../../../backend/src/backend/send_outcome.js"
import { createDisplayProjectionOwner } from "../../../backend/src/backend/display_projection.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "@hh/desktop-event-dispatcher"
import { error as protocolError, object, isRenderItem } from "@hh/desktop-protocol"
const { pendingRetryRow, retryRow, retryAttemptFailureRow, retryWaitingRow, retryRowId, retryModelConfirmed, projectHistory,
  createDisplayProjection, displayPayloadTypes } = createDisplayProjectionOwner({
    createToolStatusParser, parseRetryEvent, toolRowId, error: protocolError, object, isRenderItem,
  })
import { createRetryHandle } from "@hh/chat-presentation-core"
import { groupToolRuns } from "../../chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"
import type { SessionEvent } from "../internal/session/src/session.types.js"
import { createUiState } from "../../../backend/src/backend/ui_state.js"

const error = { source: "provider", operation: "request", type: "connection_error",
  message: "Provider disconnected", data: [], causes: [] }
function native(type: string, data: unknown, timestampMs = 100): SessionEvent {
  return { kind: "event", sequence: timestampMs, timestamp_ms: timestampMs, source: "sessions_v2",
    level: 2, type, data, references: [] }
}

describe("Session Retry UI lifecycle and outcome", () => {
  test("Retry preference persists 0–5 across app restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hh-retry-preferences-"))
    try {
      const settings = await createUiState(directory, isTextAppearance)
      expect(settings.preferences().maxRequestRetries).toBe(0)
      await settings.setPreferences({ ...settings.preferences(), maxRequestRetries: 3 })
      expect((await createUiState(directory, isTextAppearance)).preferences().maxRequestRetries).toBe(3)
      expect(() => settings.setPreferences({ ...settings.preferences(), maxRequestRetries: 6 })).toThrow()
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
  test("one retry handle updates the same row and ends before subsequent tool row", () => {
    const published: { id: string; initial: boolean; status: string; attempt: number }[] = []
    const id = retryRowId("owner", "send", "10")
    const handle = createRetryHandle(id, (row, initial) => published.push({
      id: row.id!, initial, status: row.payload.status, attempt: row.payload.attempt,
    }))
    const pending = pendingRetryRow("owner", "send", 1, 3, "10", "10")
    expect(handle.apply(pending)).toBe(true)
    expect(handle.current()?.payload.attempt).toBe(0) // Native has not started retry #1 yet.
    const first = retryRow("owner", "send", native("request_retry_started",
      { origin_turn_id: 10, previous_turn_id: 10, turn_id: 11, attempt: 1, maximum: 3 }, 200), handle.current())
    expect(first).not.toBeNull()
    expect(handle.apply(first!)).toBe(true)
    const secondPending = pendingRetryRow("owner", "send", 2, 3, "11", "10", handle.current())
    expect(handle.apply(secondPending)).toBe(true)
    expect(handle.current()?.payload.attempt).toBe(1)
    const second = retryRow("owner", "send", native("request_retry_started",
      { origin_turn_id: 10, previous_turn_id: 11, turn_id: 12, attempt: 2, maximum: 3 }, 300), handle.current())
    expect(handle.apply(second!)).toBe(true)
    const done = retryRow("owner", "send", native("request_retry_finished",
      { origin_turn_id: 10, turn_id: 12, attempt: 2, maximum: 3 }, 400), handle.current())
    expect(handle.apply(done!)).toBe(true)
    expect(handle.apply(first!)).toBe(false)
    expect(published.map(value => value.initial)).toEqual([true, false, false, false, false])
    expect(published.map(value => value.id)).toEqual([id, id, id, id, id])
    expect(handle.current()?.payload).toEqual({ status: "completed", attempt: 2, maximum: 3, turnId: "12" })
    const groups = groupToolRuns([done!, { type: "tool", name: "cancel",
      payload: { status: "completed" } }])
    expect(groups).toHaveLength(2)
  })

  test("waiting for retry #5 shows 4/5 until native request_retry_started #5", () => {
    const nativeFourth = retryRow("owner", "send", native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 13, turn_id: 14, attempt: 4, maximum: 5,
    }, 400))!
    expect(nativeFourth.payload).toEqual({ status: "running", attempt: 4, maximum: 5, turnId: "14" })
    const waitingFifth = pendingRetryRow("owner", "send", 5, 5, "14", "10",
      nativeFourth, 25_000, 100_000)
    expect(waitingFifth.payload).toEqual({
      status: "running", attempt: 4, maximum: 5, turnId: "14",
      waitUntilMs: 125_000, upcomingAttempt: 5,
    })
    const nativeFifth = retryRow("owner", "send", native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 14, turn_id: 15, attempt: 5, maximum: 5,
    }, 500), waitingFifth)!
    expect(nativeFifth.payload).toEqual({
      status: "running", attempt: 5, maximum: 5, turnId: "15",
    })
    expect(() => pendingRetryRow("owner", "send", 5, 5, "14", "10",
      nativeFifth, 25_000)).toThrow()
  })
  test("native failure between retry attempts retains identity, error and the backoff deadline in RAM and DB", async () => {
    const document = JSON.parse(readFileSync(new URL("../../../lib/tool-status/tool_status.json", import.meta.url), "utf8"))
    expect(displayPayloadTypes(document)).toContain("request_retry_attempt_failed")
    const start = native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 10, turn_id: 11, attempt: 1, maximum: 3,
    }, 100)
    const failed = native("request_retry_attempt_failed", {
      origin_turn_id: 10, turn_id: 11, attempt: 1, maximum: 3, error,
    }, 200)
    const waiting: SessionEvent = { kind: "event", sequence: 300, timestamp_ms: 300,
      source: "chat_workspace", type: "retry_waiting", level: 2,
      references: [{ type: "desktop_run_id", value: "send" }],
      data: { upcoming_attempt: 2, maximum: 3, failed_turn_id: "11",
        origin_turn_id: "10", wait_until_ms: 10300 } }
    const started = retryRow("owner", "send", start)!
    const afterFailure = retryAttemptFailureRow("owner", "send", failed, started)!
    expect(afterFailure.payload).toEqual({
      status: "running", attempt: 1, maximum: 3, turnId: "11", lastFailedAttempt: 1,
    })
    const afterWaiting = retryWaitingRow("owner", "send", waiting, afterFailure)!
    expect(afterWaiting.payload).toEqual({
      status: "running", attempt: 1, maximum: 3, turnId: "11",
      waitUntilMs: 10300, upcomingAttempt: 2, lastFailedAttempt: 1,
    })
    const delayedFailure = retryAttemptFailureRow("owner", "send", failed, afterWaiting)!
    expect(delayedFailure.payload).toEqual(afterWaiting.payload)
    const next = retryRow("owner", "send", native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 11, turn_id: 12, attempt: 2, maximum: 3,
    }, 10400), delayedFailure)!
    expect(next.payload).toEqual({
      status: "running", attempt: 2, maximum: 3, turnId: "12", lastFailedAttempt: 1,
    })
    const events = [start, failed, waiting].map((event, index) => ({
      ...event, row_position: index + 1,
      references: [{ type: "desktop_run_id", value: "send" }],
    }))
    const historical = projectHistory("owner", events, [], document)
    expect(historical).toHaveLength(1)
    expect(historical[0]).toMatchObject({
      id: retryRowId("owner", "send", "10"), payload: afterWaiting.payload,
    })
    const live = createDisplayProjection("owner", document, {
      tool: async () => null, row: async () => null,
      terminal: async () => ({ ansiBase64: "", completed: true }),
    })
    for (const event of events) await live.event(event)
    expect(live.changes().rows[0]?.row).toMatchObject({ payload: afterWaiting.payload })
  })
  test("native exhaustion fails the final retry row and never waits for a further attempt", () => {
    const start = retryRow("owner", "send", native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 14, turn_id: 15, attempt: 5, maximum: 5,
    }))!
    const exhausted = retryRow("owner", "send", native("request_retry_exhausted", {
      origin_turn_id: 10, turn_id: 15, attempt: 5, maximum: 5,
    }, 250), start)!
    expect(exhausted.payload).toEqual({
      status: "failed", attempt: 5, maximum: 5, turnId: "15",
    })
    expect(exhausted.lifecycle?.status).toBe("failed")
    expect(exhausted.lifecycle?.finishedAtMs).toBe(250)
    expect(retryAttemptFailureRow("owner", "send", native("request_retry_attempt_failed", {
      origin_turn_id: 10, turn_id: 14, attempt: 4, maximum: 5, error,
    }, 300), exhausted)).toBeNull()
  })

  test("out-of-order native proof cannot erase the next backoff countdown", () => {
    const waiting: SessionEvent = { kind: "event", sequence: 22, timestamp_ms: 1_000,
      source: "chat_workspace", type: "retry_waiting", level: 2, references: [],
      data: { upcoming_attempt: 2, maximum: 5, failed_turn_id: "11",
        origin_turn_id: "10", wait_until_ms: 11_000 } }
    const prior = retryWaitingRow("owner", "send", waiting)
    expect(prior?.payload.attempt).toBe(0)
    const delayedNativeFirst = retryRow("owner", "send", native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 10, turn_id: 11, attempt: 1, maximum: 5,
    }, 2_000), prior!)!
    expect(delayedNativeFirst.payload).toEqual({ status: "running",
      attempt: 1, maximum: 5, turnId: "11", waitUntilMs: 11_000, upcomingAttempt: 2 })
    const second = retryRow("owner", "send", native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 11, turn_id: 12, attempt: 2, maximum: 5,
    }, 11_000), delayedNativeFirst)!
    expect(second.payload).toEqual({ status: "running", attempt: 2, maximum: 5, turnId: "12" })
  })

  test("backoff is a durable dispatched event, also projected identically after DB restoration", async () => {
    const document = JSON.parse(readFileSync(new URL("../../../lib/tool-status/tool_status.json", import.meta.url), "utf8"))
    expect(displayPayloadTypes(document)).toContain("retry_waiting")
    const waiting: SessionEvent & { row_position: number } = { kind: "event", sequence: 1,
      timestamp_ms: 100_000, source: "chat_workspace", type: "retry_waiting", level: 2,
      row_position: 1, references: [{ type: "desktop_run_id", value: "send" }],
      data: { upcoming_attempt: 1, maximum: 5, failed_turn_id: "10",
        origin_turn_id: "10", wait_until_ms: 105_000 } }
    const row = retryWaitingRow("owner", "send", waiting)
    expect(row?.payload).toEqual({ status: "running", attempt: 0, maximum: 5,
      turnId: "10", waitUntilMs: 105_000, upcomingAttempt: 1 })
    const historical = projectHistory("owner", [waiting], [], document)
    expect(historical).toHaveLength(1)
    expect(historical[0]?.id).toBe(row?.id)
    expect(historical[0]?.type).toBe("tool")
    const projection = createDisplayProjection("owner", document, {
      tool: async () => null, row: async () => null,
      terminal: async () => ({ ansiBase64: "", completed: true }),
    })
    await projection.event(waiting)
    expect(projection.changes().rows[0]?.row).toMatchObject({ id: row?.id, payload: row?.payload })
  })

  test("first confirmed model output settles only the matching retry turn before request_finished", () => {
    const published: string[] = []
    const id = retryRowId("owner", "send", "10")
    const handle = createRetryHandle(id, row => published.push(row.lifecycle!.status))
    handle.apply(pendingRetryRow("owner", "send", 1, 3, "10", "10"))
    const started = retryRow("owner", "send", native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 10, turn_id: 11, attempt: 1, maximum: 3,
    }, 200), handle.current())!
    handle.apply(started)
    expect(retryModelConfirmed(native("model_response_started", { turn_id: 12 }), handle.current())).toBe(false)
    expect(retryModelConfirmed(native("model_response_started", { turn_id: 11 }), handle.current())).toBe(true)
    expect(handle.settle("completed", Date.now())).toBe(true)
    expect(handle.current()?.lifecycle?.status).toBe("completed")
    // Subsequent terminal native notification cannot restart a settled retry.
    expect(retryModelConfirmed(native("model_response_started", { turn_id: 11 }), handle.current())).toBe(false)
    expect(handle.apply(started)).toBe(false)
    expect(published).toEqual(["running", "running", "completed"])
  })

  test("native retry consumes only its failed turn; successful Send remains valid", () => {
    const outcome = createSendOutcome("owner", "send", is_hh_error)
    outcome.observe(native("request_start", { turn_id: 10 }))
    outcome.observe(native("request_failed", { turn_id: 10, error }))
    outcome.observe(native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 10, turn_id: 11, attempt: 1, maximum: 2,
    }))
    outcome.observe(native("request_start", { turn_id: 11 }))
    outcome.observe(native("model_response_started", { turn_id: 11 }))
    outcome.observe(native("request_finished", { turn_id: 11 }))
    outcome.observe(native("session_finished", { turn_id: 11 }))
    expect(() => outcome.verify([{ type: "reply", content: "Recovered reply" }])).not.toThrow()
  })

  test("a failed Request after model response cannot be erased by a retry event on another turn", () => {
    const outcome = createSendOutcome("owner", "send", is_hh_error)
    outcome.observe(native("model_response_started", { turn_id: 13 }))
    outcome.observe(native("request_failed", { turn_id: 13, error }))
    outcome.observe(native("request_retry_started", {
      origin_turn_id: 10, previous_turn_id: 10, turn_id: 14, attempt: 1, maximum: 2,
    }))
    outcome.observe(native("session_finished", { turn_id: 13 }))
    expect(() => outcome.verify([{ type: "reply", content: "Partial response" }])).toThrow("Provider disconnected")
  })

  test("Cancel during backoff settles the same row and survives durable display recovery", async () => {
    const document = JSON.parse(readFileSync(new URL("../../../lib/tool-status/tool_status.json", import.meta.url), "utf8"))
    expect(displayPayloadTypes(document)).toContain("retry_display_settled")
    const id = retryRowId("owner", "send", "10")
    const handle = createRetryHandle(id, () => undefined)
    expect(handle.apply(pendingRetryRow("owner", "send", 1, 3, "10", "10", undefined))).toBe(true)
    expect(handle.settle("failed", Date.now() + 1)).toBe(true)
    expect(handle.settle("completed", Date.now() + 2)).toBe(false)
    const receipt = { source: "chat_workspace", type: "retry_display_settled",
      timestamp_ms: Date.now() + 1, row_position: 1,
      references: [{ type: "desktop_run_id", value: "send" }], data: { row: handle.current() } }
    const historical = projectHistory("owner", [receipt], [], document)
    expect(historical).toHaveLength(1)
    expect(historical[0]?.id).toBe(id)
    expect(historical[0]?.type).toBe("tool")
    const display = createDisplayProjection("owner", document, {
      tool: async () => null, row: async () => null,
      terminal: async () => ({ ansiBase64: "", completed: true }),
    })
    await display.event(receipt)
    expect(display.changes().rows).toHaveLength(1)
    expect(display.changes().rows[0]?.row.id).toBe(id)
  })

  test("Session native failure includes its original provider cause", () => {
    const outcome = createSendOutcome("owner", "send", is_hh_error)
    outcome.observe(native("failed", { error }))
    expect(() => outcome.verify([])).toThrow("Provider disconnected")
  })
})
