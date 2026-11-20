import assert from "node:assert/strict"
import { test } from "node:test"
import { isConfirmDraftRequestId, isRequest } from "../dist/protocol.public.js"

const legacy = { method: "confirm_draft", conversationId: "conv-1", draftId: "draft-1" }

test("confirm_draft accepts legacy exact shape or optional managed request ID", () => {
  assert.equal(isRequest(legacy), true)
  assert.equal(isRequest({ ...legacy, requestId: "confirm-id-1" }), true)
  assert.equal(isRequest({ ...legacy, requestId: "định-danh-🌍" }), true)
  assert.equal(isRequest({ ...legacy, requestId: "x".repeat(256) }), true)
  assert.equal(isRequest({ method: "remove_draft", conversationId: "conv-1",
    draftId: "draft-1" }), true)
})

test("confirm_draft strictly rejects forged proof/owner/priority/Send fields", () => {
  const base = { ...legacy, requestId: "managed-outer-id" }
  for (const fields of [
    { inclusion: { confirmRequestId: "fake", sendId: "fake", nativeTurnId: "1" } },
    { proof: { nativeTurnId: "1" } }, { userId: "attacker" },
    { backendId: "attacker-backend" }, { priorityLane: "stop" },
    { sendId: "user-send" }, { items: { model_id: "spoof" } },
    { nested: {} }, { requestId: undefined },
  ]) assert.equal(isRequest({ ...base, ...fields }), false)
  assert.equal(isRequest({ ...legacy, requestId: undefined }), false)
  assert.equal(isRequest({ ...legacy, extra: false }), false)
})

test("confirm_draft request ID bounded by 256 UTF-8 bytes, no controls or unpaired UTF-16", () => {
  for (const requestId of [
    "", "x".repeat(257), "é".repeat(129), "🌍".repeat(65),
    "\0", "a\0b", "\n", "\t", "\u001f", "\u007f", "\u0080", "\u009f",
    "\ud800", "\udc00", "one\ud800two", "one\udc00two",
    123, null, [], {}, true,
  ]) {
    assert.equal(isConfirmDraftRequestId(requestId), false)
    assert.equal(isRequest({ ...legacy, requestId }), false)
  }
  assert.equal(isConfirmDraftRequestId("🌍".repeat(64)), true)
  assert.equal(isRequest({ ...legacy, requestId: "🌍".repeat(64) }), true)
})
