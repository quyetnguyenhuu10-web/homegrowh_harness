import test from "node:test"
import assert from "node:assert/strict"
import { pauseSession, resumeSession } from "../dist/commands.js"

test("native pause/resume commands are independent controls without timeout payload", () => {
  assert.deepEqual(pauseSession(7n), { value: [7n, 20], error: null })
  assert.deepEqual(resumeSession(8n), { value: [8n, 21], error: null })
  for (const id of [0n, -1n, 0, 1.5, "7", null]) {
    assert.notEqual(pauseSession(id).error, null)
    assert.notEqual(resumeSession(id).error, null)
  }
})
