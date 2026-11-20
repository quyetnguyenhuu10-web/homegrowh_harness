import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { parseRetryEvent } from "../dist/tool_status.public.js"

const native = (type, data) => ({ source: "sessions_v2", type, data })

test("Retry uses one independent UI lifecycle and never joins provider tool groups", () => {
  const schema = JSON.parse(readFileSync(new URL("../dist/tool_status.json", import.meta.url), "utf8"))
  assert.deepEqual(schema.uiOwned, ["cancel", "summary", "retry"])
  assert.equal(Object.hasOwn(schema.tools, "retry"), false)
  assert.deepEqual(parseRetryEvent(native("request_retry_started", {
    previous_turn_id: 7, origin_turn_id: 7, turn_id: 8, attempt: 1, maximum: 3,
  })), { kind: "started", originTurnId: "7", turnId: "8", attempt: 1, maximum: 3 })
  assert.deepEqual(parseRetryEvent(native("request_retry_started", {
    previous_turn_id: 8, origin_turn_id: 7, turn_id: 9, attempt: 2, maximum: 3,
  })), { kind: "started", originTurnId: "7", turnId: "9", attempt: 2, maximum: 3 })
  assert.deepEqual(parseRetryEvent(native("request_retry_finished", {
    origin_turn_id: 7, turn_id: 9, attempt: 2, maximum: 3,
  })), { kind: "finished", originTurnId: "7", turnId: "9", attempt: 2, maximum: 3 })
  assert.deepEqual(parseRetryEvent(native("request_retry_exhausted", {
    origin_turn_id: 7, turn_id: 10, attempt: 3, maximum: 3,
  })), { kind: "failed", originTurnId: "7", turnId: "10", attempt: 3, maximum: 3 })
  assert.equal(parseRetryEvent(native("tool_snapshot", { turn_id: 9 })), null)
  assert.equal(parseRetryEvent(native("request_failed", { turn_id: 9 })), null)
})

test("Retry parser rejects invalid native correlation", () => {
  assert.throws(() => parseRetryEvent(native("request_retry_started", {
    origin_turn_id: 7, turn_id: 8, attempt: 4, maximum: 3,
  })))
  assert.throws(() => parseRetryEvent(native("request_retry_finished", {
    origin_turn_id: 0, turn_id: 8, attempt: 1, maximum: 3,
  })))
})
