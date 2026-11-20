import assert from "node:assert/strict"
import { test } from "node:test"
import { retryRequest } from "../dist/commands.js"

test("Retry exposes exact native opcode 22 with original/failed turn and monotonic command ID", () => {
  const result = retryRequest(18n, 7n, 5n, 2, 4)
  assert.equal(result.error, null)
  assert.deepEqual(result.value, [18n, 22, {
    failed_turn_id: 7n, origin_turn_id: 5n, attempt: 2, maximum: 4,
  }])
})

test("Retry rejects missing or invalid IDs and attempt bounds before entering native", () => {
  for (const args of [
    [0n, 7n, 5n, 1, 4],
    [1n, 0n, 5n, 1, 4],
    [1n, 7n, 0n, 1, 4],
    [1n, 7n, 5n, 0, 4],
    [1n, 7n, 5n, 5, 4],
    [1n, 7n, 5n, 1, 101],
    [1n, 7n, 5n, 1.5, 4],
  ]) assert.notEqual(retryRequest(...args).error, null)
})
