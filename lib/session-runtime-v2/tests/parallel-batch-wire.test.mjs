import test from "node:test"
import assert from "node:assert/strict"
import { approveTools } from "../dist/commands.js"

test("provider-indexed tool batch uses one native command without duplicating call IDs", () => {
  assert.deepEqual(approveTools(9n, 3n, [0n, 1n, 2n]), {
    value: [9n, 19, { turn_id: 3n, tool_indices: [0n, 1n, 2n] }],
    error: null,
  })
  for (const indexes of [[], [1n, 1n], [2n, 1n], [0n, -1], Array(65).fill(0n)]) {
    assert.notEqual(approveTools(9n, 3n, indexes).error, null)
  }
})
