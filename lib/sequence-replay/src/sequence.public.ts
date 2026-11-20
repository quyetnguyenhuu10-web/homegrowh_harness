/**
 * Ordered JSON envelopes for ONE unidirectional transport hop.
 *
 * A composition owner creates independent senders/receivers for each of:
 * App→Gateway, Gateway→Backend, Backend→Gateway, Gateway→App.
 *
 * No I/O, timers, global state, HTTP, retry, Session, persistence or imports.
 * Caller injects the digest primitive and owns authentication, durable journal,
 * idempotent side effects and recovery after a process crash.
 */
export type JsonValue = null | string | boolean | number | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export type OrderedEnvelope = Readonly<{
  streamId: string
  streamEpoch: string
  sequence: string
  messageId: string
  bodyHash: string
  body: JsonValue
}>

export type SequenceCode =
  | "invalid_argument" | "invalid_json_body" | "invalid_sequence" | "sequence_exhausted"
  | "scope_mismatch" | "epoch_mismatch" | "body_mismatch" | "duplicate_identity"
  | "buffer_full" | "replay_unavailable" | "future_cursor" | "cursor_regression"
  | "concurrent_drain"

export class SequenceFault extends Error {
  readonly code: SequenceCode
  constructor(code: SequenceCode, message: string) {
    super(message)
    this.name = "SequenceFault"
    this.code = code
  }
}

type Digest = (canonicalBody: string) => string
type Scope = { streamId: string; streamEpoch: string; digest: Digest }
type Stored = { sequence: bigint; messageId: string; canonical: string; bodyHash: string }
const MAX_SEQUENCE = (1n << 64n) - 1n
const MAX_DEPTH = 64
const MAX_BODY_BYTES = 1024 * 1024
const fail = (code: SequenceCode, message: string): never => { throw new SequenceFault(code, message) }

function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || value.includes("\0"))
    return fail("invalid_argument", field + " is invalid")
  return value
}

function positiveBound(value: number | undefined, fallback: number, name: string): number {
  const count = value ?? fallback
  if (!Number.isSafeInteger(count) || count < 1 || count > 1_000_000)
    return fail("invalid_argument", name + " must be an integer in 1..1000000")
  return count
}

function sequence(value: unknown, allowZero = true): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 20)
    return fail("invalid_sequence", "Sequence must be a canonical decimal uint64 string")
  const parsed = BigInt(value)
  if (parsed > MAX_SEQUENCE || (!allowZero && parsed === 0n))
    return fail("invalid_sequence", "Sequence is outside the permitted range")
  return parsed
}

/** Stable JSON serialization: no toJSON, getters, cycles, undefined, NaN or sparse arrays.
 * Keys use JavaScript UTF-16 ascending; not a claim of RFC 8785 JCS compatibility.
 * Both ends MUST use this canonicalization contract before hashing.
 */
export function canonicalJson(body: unknown): string {
  const visited = new Set<object>()
  const visit = (value: unknown, depth: number): string => {
    if (depth > MAX_DEPTH) return fail("invalid_json_body", "JSON body exceeds nesting limit")
    if (value === null || typeof value === "string" || typeof value === "boolean")
      return JSON.stringify(value)
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return fail("invalid_json_body", "Non-finite JSON number")
      return JSON.stringify(value)
    }
    if (typeof value !== "object" || value === null)
      return fail("invalid_json_body", "JSON body contains a non-JSON value")
    if (visited.has(value)) return fail("invalid_json_body", "Cyclic JSON body")
    visited.add(value)
    try {
      if (Array.isArray(value)) {
        const parts: string[] = []
        for (let i = 0; i < value.length; i++) {
          const own = Object.getOwnPropertyDescriptor(value, i)
          if (!own || !Object.hasOwn(own, "value"))
            return fail("invalid_json_body", "Sparse or accessor-based JSON array")
          parts.push(visit(own.value, depth + 1))
        }
        return "[" + parts.join(",") + "]"
      }
      const prototype: unknown = Object.getPrototypeOf(value)
      if (prototype !== Object.prototype && prototype !== null)
        return fail("invalid_json_body", "JSON object must be a plain record")
      const objectValue = value as Record<string, unknown>
      const keys = Reflect.ownKeys(objectValue)
      if (keys.some(key => typeof key !== "string"))
        return fail("invalid_json_body", "JSON symbols are not supported")
      const parts: string[] = []
      for (const key of (keys as string[]).sort()) {
        const own = Object.getOwnPropertyDescriptor(objectValue, key)
        if (!own || !own.enumerable || !Object.hasOwn(own, "value"))
          return fail("invalid_json_body", "JSON body cannot contain getters or hidden fields")
        parts.push(JSON.stringify(key) + ":" + visit(own.value, depth + 1))
      }
      return "{" + parts.join(",") + "}"
    } finally { visited.delete(value) }
  }
  const canonical = visit(body, 0)
  if (new TextEncoder().encode(canonical).length > MAX_BODY_BYTES)
    return fail("invalid_json_body", "Canonical JSON body exceeds 1 MiB")
  return canonical
}

function digestFor(hash: Digest, canonical: string): string {
  const value = hash(canonical)
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]*:[a-f0-9]{16,256}$/.test(value))
    return fail("invalid_argument", "Digest adapter must return algorithm:lowercase_hex")
  return value
}

function scope(options: Scope): void {
  identifier(options.streamId, "streamId")
  identifier(options.streamEpoch, "streamEpoch")
  if (typeof options.digest !== "function")
    fail("invalid_argument", "A canonical JSON digest adapter is required")
}

function envelope(options: Scope, stored: Stored): OrderedEnvelope {
  return {
    streamId: options.streamId, streamEpoch: options.streamEpoch,
    sequence: stored.sequence.toString(), messageId: stored.messageId,
    bodyHash: stored.bodyHash, body: JSON.parse(stored.canonical) as JsonValue,
  }
}

function record(options: Scope, packet: OrderedEnvelope): Stored {
  if (!packet || typeof packet !== "object")
    return fail("invalid_argument", "Envelope must be an object")
  if (packet.streamId !== options.streamId)
    return fail("scope_mismatch", "Envelope belongs to another stream")
  if (packet.streamEpoch !== options.streamEpoch)
    return fail("epoch_mismatch", "Envelope belongs to another stream epoch")
  const n = sequence(packet.sequence, false)
  identifier(packet.messageId, "messageId")
  const canonical = canonicalJson(packet.body)
  const expected = digestFor(options.digest, canonical)
  if (packet.bodyHash !== expected)
    return fail("body_mismatch", "Envelope body differs from the declared digest")
  return { sequence: n, messageId: packet.messageId, canonical, bodyHash: expected }
}

function same(left: Stored, right: Stored): boolean {
  return left.sequence === right.sequence && left.messageId === right.messageId
    && left.canonical === right.canonical && left.bodyHash === right.bodyHash
}

export function createSequenceSender(options: Scope & { maxEntries?: number }) {
  scope(options)
  const maxEntries = positiveBound(options.maxEntries, 1024, "maxEntries")
  const entries = new Map<bigint, Stored>()
  const identities = new Map<string, Stored>()
  const receiverAcks = new Map<string, bigint>()
  let next = 1n

  return {
    publish(messageId: string, body: JsonValue): OrderedEnvelope {
      identifier(messageId, "messageId")
      const canonical = canonicalJson(body)
      const existing = identities.get(messageId)
      if (existing) {
        if (canonical !== existing.canonical)
          return fail("body_mismatch", "Same message ID has different content")
        return envelope(options, existing)
      }
      if (next > MAX_SEQUENCE)
        return fail("sequence_exhausted", "Stream epoch sequence is exhausted")
      // Validate digest BEFORE consuming a number: a failed publish must not
      // leave an un-replayable sequence hole.
      const bodyHash = digestFor(options.digest, canonical)
      const stored: Stored = { sequence: next++, messageId, canonical, bodyHash }
      entries.set(stored.sequence, stored)
      identities.set(messageId, stored)
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value as bigint
        const removed = entries.get(oldest)!
        entries.delete(oldest)
        identities.delete(removed.messageId)
      }
      return envelope(options, stored)
    },
    replay(afterSequence: string, limit = 64) {
      const after = sequence(afterSequence)
      const count = positiveBound(limit, 64, "replay limit")
      const head = next - 1n
      if (after > head) return fail("future_cursor", "Replay cursor is ahead of sender")
      const earliest = entries.keys().next().value as bigint | undefined
      if (earliest !== undefined && after + 1n < earliest)
        return fail("replay_unavailable", "Requested events have left replay retention")
      const events: OrderedEnvelope[] = []
      for (const [id, item] of entries) {
        if (id > after) events.push(envelope(options, item))
        if (events.length === count) break
      }
      return { events, nextSequence: (after + BigInt(events.length) + 1n).toString(),
        hasMore: head > after + BigInt(events.length), headSequence: head.toString() }
    },
    receipt(messageId: string): OrderedEnvelope | null {
      identifier(messageId, "messageId")
      const item = identities.get(messageId)
      return item ? envelope(options, item) : null
    },
    acknowledge(receiverId: string, lastAppliedSequence: string): string {
      identifier(receiverId, "receiverId")
      const ack = sequence(lastAppliedSequence)
      if (ack > next - 1n)
        return fail("future_cursor", "Receiver ACK exceeds sender head")
      const previous = receiverAcks.get(receiverId) ?? 0n
      if (ack < previous)
        return fail("cursor_regression", "Receiver ACK moved backwards")
      receiverAcks.set(receiverId, ack)
      return ack.toString()
    },
    acknowledged(receiverId: string): string {
      identifier(receiverId, "receiverId")
      return (receiverAcks.get(receiverId) ?? 0n).toString()
    },
    head(): string { return (next - 1n).toString() },
  }
}

export function createSequenceReceiver(options: Scope & {
  maxBuffered?: number
  maxHistory?: number
  maxAhead?: number
}) {
  scope(options)
  const maxBuffered = positiveBound(options.maxBuffered, 128, "maxBuffered")
  const maxHistory = positiveBound(options.maxHistory, 1024, "maxHistory")
  const maxAhead = positiveBound(options.maxAhead, 4096, "maxAhead")
  const pending = new Map<bigint, Stored>()
  const history = new Map<bigint, Stored>()
  const identities = new Map<string, bigint>()
  let applied = 0n
  let draining = false
  const cursor = () => ({
    lastAppliedSequence: applied.toString(),
    expectedSequence: (applied + 1n).toString(),
    buffered: pending.size,
  })
  return {
    receive(packet: OrderedEnvelope) {
      const item = record(options, packet)
      const n = item.sequence
      if (n <= applied) {
        const earlier = history.get(n)
        if (!earlier)
          return fail("replay_unavailable", "Duplicate older than receiver proof retention")
        if (!same(earlier, item))
          return fail("body_mismatch", "Conflicting body or ID for applied sequence")
        return { status: "duplicate" as const, ...cursor() }
      }
      const knownId = identities.get(item.messageId)
      if (knownId !== undefined && knownId !== n)
        return fail("duplicate_identity", "Message ID is assigned to another sequence")
      const buffered = pending.get(n)
      if (buffered) {
        if (!same(buffered, item))
          return fail("body_mismatch", "Conflicting body or ID for buffered sequence")
        return { status: "duplicate" as const, ...cursor() }
      }
      if (n - applied > BigInt(maxAhead))
        return fail("buffer_full", "Sequence gap exceeds bounded lookahead")
      // Never reject the exact missing head solely because later arrivals
      // filled the reorder buffer; otherwise a full buffer deadlocks recovery.
      if (pending.size >= maxBuffered && n !== applied + 1n)
        return fail("buffer_full", "Out-of-order buffer is full")
      pending.set(n, item)
      identities.set(item.messageId, n)
      return { status: n === applied + 1n ? "ready" as const : "gap" as const, ...cursor() }
    },
    /** Apply is awaited BEFORE ACK/cursor advances. Caller makes side-effects
     * idempotent and commits a durable receipt before resolving apply().
     * No automatic replay of business commands occurs in this library.
     */
    async drain(apply: (packet: OrderedEnvelope) => void | Promise<void>) {
      if (draining) return fail("concurrent_drain", "Receiver drain is already active")
      draining = true
      let count = 0
      try {
        for (;;) {
          const nextId = applied + 1n
          const item = pending.get(nextId)
          if (!item) break
          await apply(envelope(options, item))
          pending.delete(nextId)
          history.set(nextId, item)
          applied = nextId
          count++
          while (history.size > maxHistory) {
            const oldest = history.keys().next().value as bigint
            const removed = history.get(oldest)!
            history.delete(oldest)
            identities.delete(removed.messageId)
          }
        }
      } finally { draining = false }
      return { applied: count, ...cursor() }
    },
    cursor,
  }
}
