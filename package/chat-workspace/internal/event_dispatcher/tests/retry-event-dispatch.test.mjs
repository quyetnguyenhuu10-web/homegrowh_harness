import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile } from "node:fs/promises"
import { createToolEventDispatcher } from "../dist/dispatcher.public.js"

const document = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))

test("backoff and native retry lifecycle use one dispatcher event lane, never an optimistic UI call", async () => {
  const dispatcher = createToolEventDispatcher({ document, autoDispatch: false,
    locateConversation: () => ({ directory: "D:/not-used", file: "conversation.db" }),
    database: { invoke: async () => ({ value: null, error: null }) },
  })
  try {
    const buffer = dispatcher.sessionBuffer("owner", "send")
    const observed = []
    buffer.observeSessionEvent(event => observed.push(event))
    assert.throws(() => buffer.observeSessionEvent(() => {}), cause =>
      cause?.type === "protocol_error" && /already registered/.test(cause.message))
    const waiting = { kind: "event", sequence: 1, timestamp_ms: 1000,
      source: "chat_workspace", type: "retry_waiting", level: 2,
      references: [{ type: "desktop_run_id", value: "send" }], data: {
        upcoming_attempt: 1, maximum: 5, failed_turn_id: "10", origin_turn_id: "10",
        wait_until_ms: 6000,
      } }
    const started = { kind: "event", sequence: 2, timestamp_ms: 6000,
      source: "sessions_v2", type: "request_retry_started", level: 2, references: [],
      data: { previous_turn_id: 10, turn_id: 11, origin_turn_id: 10, attempt: 1, maximum: 5 } }
    buffer.push(waiting, started)
    assert.deepEqual(observed.map(event => event.type), ["retry_waiting", "request_retry_started"])
    assert.equal(buffer.pending(), 2)
    assert.deepEqual(buffer.readBatch().events.map(event => event.type),
      ["retry_waiting", "request_retry_started"])
    // Duplicate transport receipts do not re-render; persistence remains a separate concern.
    buffer.push(started)
    assert.equal(observed.length, 2)
  } finally { await dispatcher.dispose() }
})
