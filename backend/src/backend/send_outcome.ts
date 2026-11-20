import type { ChatRenderItem, ProtocolError as HHError } from "@hh/desktop-protocol/types"

/** Only the event discriminator and data cross into outcome verification.
 * Native lifecycle and durable ordering stay with the Session owner. */
type OutcomeEvent = { source: string; type: string; data: unknown }
/** A native Request aborted by Stop can be wrapped by Session V2 in one or
 * more dependency_error envelopes. Never classify unrelated provider errors
 * as cancellation just because a Cancel command was submitted later. */
function cancellationFailure(cause: HHError): boolean {
  if (cause.type === "cancelled") return cause.causes.length === 0
  return cause.type === "dependency_error" && cause.causes.length === 1
    && cancellationFailure(cause.causes[0]!)
}

/** Native command success is not proof that the user received an answer.
 * Keep the terminal-event and user-visible answer requirements independent of
 * transport/SQLite ACKs. This is per Send, never shared between conversations.
 */
export function createSendOutcome(conversationId: string, sendId: string,
  isError: (value: unknown) => value is HHError) {
  let finished = false
  let cancelled = false
  const failures: { turnId: string | null; error: HHError }[] = []
  let requests = 0
  let requestFinishes = 0
  let modelConfirmed = false
  const issue = (type: string, message: string, data: unknown[] = []): HHError => ({
    source: "chat_workspace", operation: "complete_send", type,
    message, data: [{ conversationId, sendId, requests, requestFinishes }, ...data], causes: [],
  })
  return {
    observe(event: OutcomeEvent) {
      if (event.source !== "sessions_v2") return
      if (event.type === "request_start") requests++
      if (event.type === "model_response_started") modelConfirmed = true
      if (event.type === "request_finished") requestFinishes++
      if (event.type === "session_finished") finished = true
      if (event.type === "cancel_finished") cancelled = true
      const retryData = event.data
      if (event.type === "request_retry_started" && retryData && typeof retryData === "object"
        && "previous_turn_id" in retryData) {
        const index = failures.findIndex(item => item.turnId === String(retryData.previous_turn_id))
        if (index >= 0) failures.splice(index, 1)
      }
      if (event.type === "request_failed" || event.type === "failed" || event.type === "session_failed") {
        const data = event.data
        const error = data && typeof data === "object" && "error" in data ? data.error : null
        failures.push({ turnId: data && typeof data === "object" && "turn_id" in data ? String(data.turn_id) : null,
          error: isError(error) ? error : issue("dependency_error",
            "Native Session reported a failed Request without an error envelope", [{ eventType: event.type, eventData: data }]) })
      }
    },
    /** Only call after the Session API and its ordered event reader return. */
    verify(rows: readonly ChatRenderItem[]): void {
      // A confirmed native Cancel is the authoritative Send result. Its
      // interrupted provider Request often emits request_failed first. Ignore
      // only that cancellation-shaped error, not real provider/cleanup errors.
      const failure = failures.find(item => !cancelled || !cancellationFailure(item.error))
      if (failure) throw failure.error
      if (cancelled && modelConfirmed) return
      // Even a user-requested Cancel cannot turn a pre-token HTTP attempt
      // into an accepted model Request.
      if (!modelConfirmed) throw issue("model_not_confirmed",
        "Native Session did not observe a model token or tool call; this Send is not accepted")
      if (!finished) throw issue("protocol_error",
        "Session ended without native session_finished acknowledgement")
      if (!rows.some(row => row.type === "reply" && row.content.trim().length > 0
        || row.type === "generated_image" && row.images.length > 0))
        throw issue("empty_response",
          "Session ended without an assistant reply or generated image; the Send must not be marked completed",
          [{ renderedTypes: [...new Set(rows.map(row => row.type))] }])
    },
  }
}
