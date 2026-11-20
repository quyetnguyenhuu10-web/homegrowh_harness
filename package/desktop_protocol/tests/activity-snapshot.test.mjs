import assert from "node:assert/strict"
import { test } from "node:test"
import { isRequest } from "../dist/protocol.public.js"

test("activity_snapshot is a read-only viewport-independent Desktop request", () => {
  assert.equal(isRequest({ method: "activity_snapshot" }), true)
  assert.equal(isRequest({ method: "unknown_activity_snapshot" }), false)
})
