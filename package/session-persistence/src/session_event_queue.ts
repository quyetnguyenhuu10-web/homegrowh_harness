import { deserialize, serialize } from "node:v8"
import { normalize_error } from "@hh/error-contract"

/** Root-owned snapshots. ACK only follows an observed read or a committed
 * complete Session journal; caller mutations cannot rewrite queued history. */
export function createSessionEventQueue() {
  let acknowledged = 0
  let lastRead = 0
  const entries: Buffer[] = []
  const slice = (offset: number, limit: number) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
      throw { source: "desktop_event_buffer", operation: "stage_chunk", type: "validation_error",
        message: "Invalid staging range", data: [{ offset, limit }], causes: [] }
    return { after: acknowledged + offset,
      events: entries.slice(offset, offset + limit).map(bytes => deserialize(Buffer.from(bytes))) as unknown[] }
  }
  return {
    push(...events: unknown[]): number {
      let snapshots: Buffer[]
      try { snapshots = events.map(event => serialize(event)) }
      catch (cause) { throw normalize_error(cause, { source: "desktop_event_buffer", operation: "push" }) }
      entries.push(...snapshots)
      return acknowledged + entries.length
    },
    markFailedUserMessage(inputId: string): boolean {
      if (!inputId || acknowledged !== 0 || lastRead !== 0)
        throw { source: "desktop_event_buffer", operation: "mark_failed_user_message", type: "state_error",
          message: "Cannot mark a finalized Session user event", data: [], causes: [] }
      for (let index = 0; index < entries.length; index++) {
        const event: unknown = deserialize(Buffer.from(entries[index]!))
        if (event && typeof event === "object" && "type" in event && event.type === "user_message"
          && "data" in event && event.data && typeof event.data === "object"
          && "input_id" in event.data && event.data.input_id === inputId) {
          entries[index] = serialize({ ...event, data: { ...event.data,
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
      try { events = entries.slice(0, count).map(bytes => deserialize(Buffer.from(bytes))) }
      catch (cause) { throw normalize_error(cause, { source: "desktop_event_buffer", operation: "read_batch" }) }
      lastRead = acknowledged + count
      return { after: acknowledged, through: lastRead, events }
    },
    stageChunk(offset: number, limit: number) {
      const chunk = slice(offset, limit)
      lastRead = acknowledged + entries.length
      return chunk
    },
    stageLiveChunk(offset: number, limit: number) { return slice(offset, limit) },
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
