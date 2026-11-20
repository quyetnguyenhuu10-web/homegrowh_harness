import { is_hh_error } from "@hh/error-contract"
import { expect, test } from "bun:test"
import { createSendOutcome } from "../../../backend/src/backend/send_outcome.js"
import type { SessionEvent } from "../../../package/chat-workspace/internal/session/src/session.types.js"
import type { ChatRenderItem } from "../../../package/chat-workspace/src/protocol.public.js"

let sequence = 0
const event = (type: string, data: unknown = {}): SessionEvent => ({
  kind: "event", source: "sessions_v2", level: 2, type,
  sequence: ++sequence, timestamp_ms: 1, references: [], data,
})
const answer: ChatRenderItem[] = [{ id: "reply", type: "reply", content: "Đã xử lý xong" }]

test("normal reply with native terminal acknowledgement is successful", () => {
  const outcome = createSendOutcome("conversation-1", "send-1", is_hh_error)
  for (const kind of ["request_start", "request_finished", "session_finished"])
    outcome.observe(event(kind))
  expect(() => outcome.verify(answer)).not.toThrow()
})

test("successful native EOF with no assistant reply cannot silently complete", () => {
  const outcome = createSendOutcome("conversation-1", "send-without-answer", is_hh_error)
  for (const kind of ["request_start", "request_finished", "session_finished"])
    outcome.observe(event(kind))
  for (const rows of [[], [{ id: "thinking", type: "thinking", content: "reasoning only" }],
    [{ id: "reply", type: "reply", content: " \n " }]] as ChatRenderItem[][]) {
    expect(() => outcome.verify(rows)).toThrow(/without an assistant reply/)
    try { outcome.verify(rows) } catch (cause) {
      expect(cause).toMatchObject({ source: "chat_workspace", operation: "complete_send",
        type: "empty_response" })
      expect((cause as { data: unknown[] }).data[0]).toMatchObject({ conversationId: "conversation-1",
        sendId: "send-without-answer", requests: 1, requestFinishes: 1 })
    }
  }
})

test("lost native completion receipt is an error despite displayed text", () => {
  const outcome = createSendOutcome("conversation-1", "missing-eof", is_hh_error)
  outcome.observe(event("request_finished"))
  expect(() => outcome.verify(answer)).toThrow(/without native session_finished/)
})

test("native request failure retains its original six-field error", () => {
  const outcome = createSendOutcome("conversation-1", "failed-request", is_hh_error)
  const failure = { source: "model_protocol", operation: "receive_model_event", type: "provider_error",
    message: "Provider rejected response", data: [{ code: 502 }], causes: [] }
  outcome.observe(event("request_failed", { error: failure }))
  outcome.observe(event("session_finished"))
  expect(() => outcome.verify(answer)).toThrow()
  try { outcome.verify(answer) } catch (cause) { expect(cause).toEqual(failure) }
})

test("explicit native Cancel may finish without an assistant reply", () => {
  const outcome = createSendOutcome("conversation-1", "cancelled", is_hh_error)
  outcome.observe(event("cancel_finished"))
  expect(() => outcome.verify([])).not.toThrow()
})

const interruptedRequest = {
  source: "sessions_v2", operation: "request", type: "dependency_error",
  message: "Provider request could not be completed", data: [], causes: [{
    source: "sessions_v2", operation: "request", type: "dependency_error",
    message: "Response request failed",
    data: [{ model: "mock-provider/default", phase: "response_request" }], causes: [{
      source: "model_protocol", operation: "request", type: "cancelled",
      message: "Request cancellation was requested", data: [], causes: [],
    }],
  }],
}

test("real native Cancel completion absorbs only the interrupted Request's cancellation error", () => {
  const outcome = createSendOutcome("conversation-1", "user-cancel", is_hh_error)
  outcome.observe(event("request_start"))
  outcome.observe(event("request_failed", { error: interruptedRequest }))
  outcome.observe(event("cancel_started"))
  // Issuing Cancel does NOT make a failed Request successful yet.
  expect(() => outcome.verify([])).toThrow()
  outcome.observe(event("cancel_finished"))
  expect(() => outcome.verify([])).not.toThrow()
})

test("provider errors remain failures even when a later Cancel completes", () => {
  const outcome = createSendOutcome("conversation-1", "real-provider-failure", is_hh_error)
  const providerFailure = { source: "model_protocol", operation: "request", type: "provider_error",
    message: "Invalid provider response", data: [], causes: [] }
  outcome.observe(event("request_failed", { error: providerFailure }))
  outcome.observe(event("cancel_finished"))
  expect(() => outcome.verify([])).toThrow()
  try { outcome.verify([]) } catch (cause) { expect(cause).toEqual(providerFailure) }
})

test("Cancel must not conceal an additional, independent native Session failure", () => {
  const outcome = createSendOutcome("conversation-1", "cancel-with-cleanup-error", is_hh_error)
  const cleanupFailure = { source: "sessions_v2", operation: "cleanup", type: "dependency_error",
    message: "Failed to close native runtime", data: [], causes: [] }
  outcome.observe(event("request_failed", { error: interruptedRequest }))
  outcome.observe(event("session_failed", { error: cleanupFailure }))
  outcome.observe(event("cancel_finished"))
  try { outcome.verify([]) } catch (cause) { expect(cause).toEqual(cleanupFailure) }
})

test("a UI Cancel request alone cannot masquerade as native successful cancellation", () => {
  const outcome = createSendOutcome("conversation-1", "not-actually-cancelled", is_hh_error)
  expect(() => outcome.verify([])).toThrow(/without native session_finished/)
})
