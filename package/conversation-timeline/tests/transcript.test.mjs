import { test } from "node:test"
import assert from "node:assert/strict"
import { createTextTranscript } from "../dist/index.js"
const identity = { conversationId: "chat", sendId: "send", streamId: "stream", timestampMs: 100 }
const transcript = () => createTextTranscript({ rowId: input =>
  JSON.stringify([input.conversationId, input.sendId, input.streamId, input.channel]) })

test("text deltas preserve whitespace/Unicode and deduplicate per conversation/send/stream", () => {
  const text = transcript()
  const delta = { ...identity, sequence: 0, fragments: [{ channel: "content", text: " chào\n" }] }
  assert.equal(text.delta(delta)[0].content, " chào\n")
  assert.deepEqual(text.delta(delta), [])
  assert.deepEqual(text.delta({ ...delta, sequence: 0 }), [])
  const next = text.delta({ ...delta, sequence: 1, fragments: [
    { channel: "reasoning", text: " nghĩ " }, { channel: "content", text: "世界" },
  ] })
  assert.equal(next[0].type, "thinking")
  assert.equal(next[1].content, " chào\n世界")
  assert.equal(next[1].tokenStream.frame, 2)
  text.delta({ ...delta, conversationId: "other" })
  text.delta({ ...delta, streamId: "other" })
  text.delta({ ...delta, sendId: "other" })
  assert.equal(text.rows().length, 5)
})

test("snapshot replaces rather than re-appends text; explicit EOF strips markers without a clock", () => {
  const text = transcript()
  text.delta({ ...identity, sequence: 0, fragments: [
    { channel: "content", text: "partial" }, { channel: "reasoning", text: "thinking" },
  ] })
  const snapshot = text.snapshot({ ...identity, timestampMs: 125, channel: "content", content: "complete" })
  assert.equal(snapshot.content, "complete")
  assert.equal(snapshot.tokenStream, undefined)
  const finished = text.finish(150)
  assert.equal(text.rows().find(row => row.type === "reply").content, "complete")
  assert.ok(finished.every(row => !row.tokenStream))
  const thinking = text.rows().find(row => row.type === "thinking")
  assert.deepEqual(thinking.lifecycle, { status: "completed", startedAtMs: 100, finishedAtMs: 150 })
  thinking.lifecycle.status = "running"
  assert.equal(text.rows().find(row => row.type === "thinking").lifecycle.status, "completed")
})

test("invalid fragments and caller identity errors preserve accumulated content", () => {
  const text = transcript()
  text.delta({ ...identity, sequence: 0, fragments: [{ channel: "content", text: "valid" }] })
  const before = text.rows()
  assert.throws(() => text.delta({ ...identity, sequence: 1,
    fragments: [{ channel: "content", text: "must not append" }, { channel: "wrong", text: "bad" }] }),
    error => error.source === "conversation_timeline" && error.causes.length === 0)
  assert.deepEqual(text.rows(), before)
  assert.throws(() => text.finish(-1), error => error.operation === "finish")
  const original = { source: "identity", operation: "row_id", type: "state_error", message: "unchanged", data: [{ id: 7 }], causes: [] }
  const failing = createTextTranscript({ rowId() { throw original } })
  assert.throws(() => failing.snapshot({ ...identity, channel: "content", content: "x" }), value => value === original)
})
