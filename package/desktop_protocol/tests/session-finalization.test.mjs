import test from "node:test"
import assert from "node:assert/strict"
import { isRequest, isRenderItem } from "../dist/protocol.public.js"

test("whole-session DB copy accepts only trusted conversation/send IDs and bounded cursors", () => {
  const valid = { method: "copy_session_raw", conversationId: "conversation_1", sendId: "send-1" }
  assert.equal(isRequest(valid), true)
  assert.equal(isRequest({ ...valid, cursor: "42" }), true)
  for (const invalid of [
    { ...valid, conversationId: "../elsewhere" },
    { ...valid, sendId: "../../other" },
    { ...valid, cursor: "x".repeat(513) },
    { ...valid, cursor: 10 },
    { ...valid, cursor: "42\0injected" },
  ]) assert.equal(isRequest(invalid), false, JSON.stringify(invalid))
})

test("feedback accepts only like/dislike/null for one finalized Send", () => {
  const valid = { method: "rate_session", conversationId: "conversation_1", sendId: "send-1" }
  for (const rating of ["like", "dislike", null])
    assert.equal(isRequest({ ...valid, rating }), true)
  for (const rating of [undefined, "", "neutral", 1, true])
    assert.equal(isRequest({ ...valid, rating }), false)
})

test("durable seal metadata is well-formed in a duration row", () => {
  const valid = { id: "duration:one", type: "session_duration", sendId: "send-1",
    firstAiRowAtMs: 10, sessionEndedAtMs: 1500 }
  assert.equal(isRenderItem(valid), true, "native EOF rows remain backwards compatible")
  assert.equal(isRenderItem({ ...valid, finalized: true, rating: "like" }), true)
  assert.equal(isRenderItem({ ...valid, finalized: true, sendStartedAtMs: 0 }), true)
  assert.equal(isRenderItem({ ...valid, firstAiRowAtMs: 1500, sessionEndedAtMs: 1500,
    sendStartedAtMs: 10, finalized: true }), true,
    "one AI row at EOF must retain the earlier user Send start")
  for (const invalid of [
    { ...valid, finalized: "true" },
    { ...valid, rating: "like and dislike" },
    { ...valid, rating: { value: "like" } },
    { ...valid, sendStartedAtMs: -1 },
    { ...valid, sendStartedAtMs: 1501 },
  ]) assert.equal(isRenderItem(invalid), false)
})
