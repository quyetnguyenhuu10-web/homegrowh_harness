/** Decode Root's journaled, bounded SSE transport fragments before any Host
 * event reaches the presentation. No timeline, EventPort or cursor schema is
 * changed by this transport-only assembly. */
const PART_BYTES = 256 * 1024
const MAX_BYTES = 64 * 1024 * 1024

type Fragment = {
  type: "hh_event_fragment"; id: string; index: number; total: number
  bytes: number; data: string
}
type Pending = { id: string; index: number; total: number; bytes: number;
  length: number; parts: Uint8Array[] }

function fragment(value: Record<string, unknown>): value is Record<string, unknown> & Fragment {
  return value.type === "hh_event_fragment"
}

export function createHostEventFragmentDecoder() {
  let pending: Pending | undefined
  return {
    reset() { pending = undefined },
    push(value: unknown): unknown | null {
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw Error("Invalid Host SSE payload")
      const packet = value as Record<string, unknown>
      if (!fragment(packet)) {
        if (pending) {
          pending = undefined
          throw Error("Host SSE fragment group was interrupted")
        }
        return value
      }
      try {
        if (typeof packet.id !== "string" || !/^[0-9a-f]{32}$/.test(packet.id)
          || !Number.isSafeInteger(packet.index) || packet.index < 0
          || !Number.isSafeInteger(packet.total) || packet.total < 2
          || !Number.isSafeInteger(packet.bytes) || packet.bytes <= 0
          || packet.bytes > MAX_BYTES || packet.total !== Math.ceil(packet.bytes / PART_BYTES)
          || typeof packet.data !== "string"
          || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(packet.data))
          throw Error("Invalid Host SSE fragment envelope")
        if (!pending) {
          if (packet.index !== 0) throw Error("Host SSE fragment group started without its first part")
          pending = { id: packet.id, index: 0, total: packet.total,
            bytes: packet.bytes, length: 0, parts: [] }
        }
        if (packet.id !== pending.id || packet.index !== pending.index
          || packet.total !== pending.total || packet.bytes !== pending.bytes)
          throw Error("Host SSE fragment is missing, repeated or out of order")
        const binary = atob(packet.data)
        const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
        const expected = Math.min(PART_BYTES, pending.bytes - pending.length)
        if (bytes.length !== expected) throw Error("Host SSE fragment length does not match its envelope")
        pending.parts.push(bytes)
        pending.length += bytes.length
        pending.index++
        if (pending.index !== pending.total) return null
        if (pending.length !== pending.bytes) throw Error("Host SSE group ended with missing data")
        const completed = new Uint8Array(pending.length)
        let offset = 0
        for (const part of pending.parts) { completed.set(part, offset); offset += part.length }
        pending = undefined
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(completed)) as unknown
      } catch (cause) {
        pending = undefined
        throw cause
      }
    },
  }
}
