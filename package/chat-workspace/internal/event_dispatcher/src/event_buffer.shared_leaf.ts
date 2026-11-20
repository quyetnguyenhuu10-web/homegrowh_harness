// @shared-leaf-reason: Dispatcher and the published event-buffer entry both need one caller-owned byte-snapshot queue with identical ACK cursor, event serialization and failure semantics across Session EOF.
// @shared-leaf-alternatives: Public dispatcher calling another Public queue creates an ownership cycle, while copying queue state into the dispatcher would duplicate buffer semantics and break direct queue consumers.
import { deserialize, serialize } from "node:v8"

/** A synchronous, caller-owned Session handoff with an explicit processed cursor. */
export function createSessionEventQueue(
  normalizeError: (cause: unknown, context: { source: string; operation: string }) => unknown) {
  let acknowledged = 0
  let lastRead = 0
  // Preserve each raw event once as an immutable, cloneable byte snapshot.
  const entries: Buffer[] = []
  const slice = (offset: number, limit: number) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
      throw { source: "desktop_event_buffer", operation: "stage_chunk", type: "validation_error",
        message: "Invalid staging range", data: [{ offset, limit }], causes: [] }
    const events = entries.slice(offset, offset + limit).map(bytes => deserialize(Buffer.from(bytes)))
    return { after: acknowledged + offset, events }
  }
  return {
    push(...events: unknown[]): number {
      let snapshots: Buffer[]
      try { snapshots = events.map(event => serialize(event)) }
      catch (cause) { throw normalizeError(cause, { source: "desktop_event_buffer", operation: "push" }) }
      entries.push(...snapshots)
      return acknowledged + entries.length
    },
    /** Backend-owned failure flag on the existing user event, before EOF.
     * Keep the event and its position; only history rendering ignores it. */
    markFailedUserMessage(inputId: string): boolean {
      if (!inputId || acknowledged !== 0 || lastRead !== 0)
        throw { source: "desktop_event_buffer", operation: "mark_failed_user_message",
          type: "state_error", message: "Cannot mark a finalized Session user event",
          data: [], causes: [] }
      for (let i = 0; i < entries.length; i++) {
        const event: unknown = deserialize(Buffer.from(entries[i]!))
        if (event && typeof event === "object" && "type" in event
          && event.type === "user_message" && "data" in event
          && event.data && typeof event.data === "object" && "input_id" in event.data
          && event.data.input_id === inputId) {
          entries[i] = serialize({ ...event, data: { ...event.data,
            user_message_failed: true, user_message_failure_stage: "before_request" } })
          return true
        }
      }
      return false
    },
    readBatch(limit = Number.MAX_SAFE_INTEGER) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw {
        source: "desktop_event_buffer", operation: "read_batch", type: "validation_error",
        message: "Batch limit must be a positive safe integer", data: [{ limit }], causes: [],
      }
      const count = Math.min(entries.length, limit)
      let events: unknown[]
      // Bun/Node deserialization can expose typed-array views into the input
      // buffer. Decode from a throwaway copy so callers cannot mutate the
      // receipt-owned snapshot through a returned Uint8Array.
      try { events = entries.slice(0, count).map(bytes => deserialize(Buffer.from(bytes))) }
      catch (cause) { throw normalizeError(cause, { source: "desktop_event_buffer", operation: "read_batch" }) }
      lastRead = acknowledged + count
      return { after: acknowledged, through: lastRead, events }
    },
    /** Non-destructive bounded slice for an all-or-nothing Session commit.
     * ACK remains forbidden until the complete Session transaction succeeds.
     */
    stageChunk(offset: number, limit: number) {
      const chunk = slice(offset, limit)
      lastRead = acknowledged + entries.length
      return chunk
    },
    /** An immutable already-proven prefix may be sent to SQLite while the
     * Session stays active. Unlike its final-EOF sibling, this inspection
     * must not seal the mutable, still-unproven tail or permit an ACK. */
    stageLiveChunk(offset: number, limit: number) {
      return slice(offset, limit)
    },
    ack(cursor: number) {
      if (!Number.isSafeInteger(cursor) || cursor < acknowledged || cursor > lastRead) throw {
        source: "desktop_event_buffer", operation: "ack", type: "state_error",
        message: "ACK must cover an observed event cursor", data: [{ cursor }], causes: [],
      }
      entries.splice(0, cursor - acknowledged)
      acknowledged = cursor
    },
    pending: () => entries.length,
  }
}
