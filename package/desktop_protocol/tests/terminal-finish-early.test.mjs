import assert from "node:assert/strict"
import { test } from "node:test"
import { isRequest } from "../dist/protocol.public.js"

const valid = {
  method: "terminal_finish_early", conversationId: "conversation-1",
  sendId: "send-1", toolCallId: "call-A", terminalId: "term-abc",
  message: "Stop here; return the stdout already collected",
}

test("terminal_finish_early requires complete command identity and bounded message", () => {
  assert.equal(isRequest(valid), true)
  assert.equal(isRequest({ ...valid, message: "" }), true)
  assert.equal(isRequest({ ...valid, message: undefined }), true)
  for (const malformed of [
    { ...valid, conversationId: "" },
    { ...valid, sendId: "" },
    { ...valid, toolCallId: "" },
    { ...valid, terminalId: "" },
    { ...valid, terminalId: "another-terminal" },
    { ...valid, message: "x".repeat(4097) },
    { ...valid, message: "unexpected\0byte" },
    { ...valid, message: 17 },
  ]) assert.equal(isRequest(malformed), false, JSON.stringify(malformed).slice(0, 160))
})
