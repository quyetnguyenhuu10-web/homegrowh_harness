// @shared-leaf-reason: The provider transcript, generated-image owner, and
// native tool dispatcher have independent sources of the first displayed AI
// row. Host Public composes their timestamps into one durable Send marker;
// this pure idempotency guard avoids separate first-row state in each owner.
// @shared-leaf-alternatives: Keeping a timer in the UI would lose data on
// reload/paging. Storing independent starts in the transcript/tool/image
// owners would produce multiple contradictory first-row timestamps.
// One Send may render thousands of deltas, several model Requests, tool calls
// and generated images. Retain only the very first assistant-owned row start
// as a small, durable event, never an SSE/token history or a UI paint time.
export type FirstAiRowStart = {
  conversationId: string
  sendId: string
  rowId: string
  rowType: "reply" | "thinking" | "tool" | "generated_image"
  timestampMs: number
}

export function createFirstAiRowClock(publish: (start: FirstAiRowStart) => void) {
  const seen = new Set<string>()
  const key = (conversationId: string, sendId: string) => JSON.stringify([conversationId, sendId])
  return {
    mark(start: FirstAiRowStart): boolean {
      if (!start.conversationId || !start.sendId || !start.rowId
        || !["reply", "thinking", "tool", "generated_image"].includes(start.rowType)
        || !Number.isSafeInteger(start.timestampMs) || start.timestampMs < 0)
        throw new TypeError("First assistant row requires its native/source event time and stable identity")
      const id = key(start.conversationId, start.sendId)
      if (seen.has(id)) return false
      publish(start)
      seen.add(id)
      return true
    },
    release(conversationId: string, sendId: string) { seen.delete(key(conversationId, sendId)) },
  }
}

/** Read the original first-row event and the already-existing native terminal
 * event from the SAME Send. No timestamp is inferred from a final snapshot,
 * a React paint, a DB commit, or the end of a different Send. */
export function firstAiRowDuration(events: readonly {
  source: string; type: string; timestamp_ms: number | bigint | string
  references: readonly { type: string; value: string }[]
  data?: unknown
}[], sendId: string) {
  const owned = events.filter(event =>
    event.references.some(ref => ref.type === "desktop_run_id" && ref.value === sendId))
  const start = owned.find(event => event.source === "chat_workspace"
    && event.type === "first_ai_row_started"
    && event.data !== null && typeof event.data === "object"
    && "row_id" in event.data && typeof event.data.row_id === "string"
    && "row_type" in event.data && typeof event.data.row_type === "string")
  if (!start || !start.data || typeof start.data !== "object"
    || !("row_id" in start.data) || !("row_type" in start.data)) return null
  const firstAiRowAtMs = Number(start.timestamp_ms)
  if (!Number.isSafeInteger(firstAiRowAtMs) || firstAiRowAtMs < 0) return null
  const end = owned.find(event => event.source === "sessions_v2"
    && ["session_finished", "session_failed", "cancel_finished"].includes(event.type)
    && Number.isSafeInteger(Number(event.timestamp_ms))
    && Number(event.timestamp_ms) >= firstAiRowAtMs)
  if (!end) return null
  const sessionEndedAtMs = Number(end.timestamp_ms)
  return {
    rowId: start.data.row_id as string,
    rowType: start.data.row_type as string,
    firstAiRowAtMs, sessionEndedAtMs,
    durationMs: sessionEndedAtMs - firstAiRowAtMs,
    endingEvent: end.type,
  }
}
