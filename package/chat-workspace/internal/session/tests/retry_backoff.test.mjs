import assert from "node:assert/strict"
import { test } from "node:test"
import { nextRetry } from "../dist/retry_backoff.js"

test("A maximum of 5 means five extra attempts only while failure continues", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(failures => nextRetry(failures, 5)), [
    { attempt: 1, waitMs: 5000 },
    { attempt: 2, waitMs: 10000 },
    { attempt: 3, waitMs: 15000 },
    { attempt: 4, waitMs: 20000 },
    { attempt: 5, waitMs: 25000 },
  ])
  assert.equal(nextRetry(5, 5), null)
  assert.equal(nextRetry(0, 0), null)
  assert.equal(nextRetry(1, 1), null)
})

test("A new Request restarts from one when the previous Request finished successfully", () => {
  assert.deepEqual(nextRetry(0, 5), { attempt: 1, waitMs: 5000 })
  assert.deepEqual(nextRetry(1, 5), { attempt: 2, waitMs: 10000 })
  assert.deepEqual(nextRetry(0, 5), { attempt: 1, waitMs: 5000 })
})

test("Invalid retry budgets and counters are rejected", () => {
  for (const [count, maximum] of [[-1, 5], [6, 7], [0, -1], [1.5, 5], [0, NaN]])
    assert.throws(() => nextRetry(count, maximum))
})
