import { normalize_error } from "@hh/error-contract"
import { deserialize, serialize } from "node:v8"

/** A synchronous, caller-owned Session handoff with an explicit processed cursor. */
export function createSessionEventQueue() {
  let acknowledged = 0
  let lastRead = 0
  // Preserve each raw event once as an immutable, cloneable byte snapshot.
  const entries: Buffer[] = []
  return {
    push(...events: unknown[]): number {
      let snapshots: Buffer[]
      try { snapshots = events.map(event => serialize(event)) }
      catch (cause) { throw normalize_error(cause, { source: "desktop_event_buffer", operation: "push" }) }
      entries.push(...snapshots)
      return acknowledged + entries.length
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
      catch (cause) { throw normalize_error(cause, { source: "desktop_event_buffer", operation: "read_batch" }) }
      lastRead = acknowledged + count
      return { after: acknowledged, through: lastRead, events }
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
