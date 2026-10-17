import { normalize_error } from "@hh/error-contract"

/** A synchronous, caller-owned Session handoff with an explicit processed cursor. */
export function createSessionEventQueue() {
  let acknowledged = 0
  let lastRead = 0
  const entries: unknown[] = []
  return {
    push(...events: unknown[]): number {
      let copied: unknown[]
      try { copied = structuredClone(events) }
      catch (cause) { throw normalize_error(cause, { source: "desktop_event_buffer", operation: "push" }) }
      entries.push(...copied)
      return acknowledged + entries.length
    },
    readBatch() {
      lastRead = acknowledged + entries.length
      return { after: acknowledged, through: lastRead, events: structuredClone(entries) }
    },
    ack(cursor: number) {
      if (!Number.isSafeInteger(cursor) || cursor < acknowledged || cursor > lastRead) throw {
        source: "desktop_event_buffer", operation: "ack", type: "state_error",
        message: "ACK must cover an observed event cursor", data: [{ cursor }], causes: [],
      }
      entries.splice(0, cursor - acknowledged)
      acknowledged = cursor
    },
  }
}
