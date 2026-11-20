import type { ClientEvent } from "./types.js"

/** An authenticated Gateway delivery, not an application Session event. */
export type ClientDeliveryRecord = Readonly<{
  sequence: string; sourceId: string; sourceSequence: string
  messageId: string; bodyHash: string; bodyJson: string
}>
export type ClientDeliveryPage = Readonly<{
  streamEpoch: string; headSequence: string; nextSequence: string
  hasMore: boolean; events: readonly ClientDeliveryRecord[]
}>
export type ClientDeliveryOptions = Readonly<{
  conversationId: string; viewId: string; after: string; streamEpoch?: string
  /** Persist these alongside a nonzero ACK cursor to pin Backend source across restart. */
  sourceEpoch?: string; sourceSequence?: string
  limit?: number
  read(request: Readonly<{ conversationId: string; after: string; limit: number }>): Promise<unknown>
  ack(request: Readonly<{ conversationId: string; sequence: string; bodyHash: string }>): Promise<unknown>
  /** Real SHA-256 of original UTF-8 source bytes; no unverified fallback. */
  sha256(bodyJson: string): string | Promise<string>
  /** Reuse the application's existing protocol decoder, not a second renderer. */
  decode(raw: unknown): ClientEvent
  /** Apply through the already-existing createChatClientState.receive buffer. */
  apply(event: ClientEvent): void | Promise<void>
}>

export class ClientDeliveryFault extends Error {
  readonly source = "chat_client"
  readonly data: readonly unknown[] = []
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string, message: string) {
    super(message)
    this.name = "ClientDeliveryFault"
  }
}
function fail(operation: string, type: string, message: string): never {
  throw new ClientDeliveryFault(operation, type, message)
}
function obj(value: unknown): Record<string, unknown> | null {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    ? value as Record<string, unknown> : null
}
function keys(value: Record<string, unknown>, names: readonly string[]) {
  return Object.keys(value).length === names.length
    && names.every(name => Object.hasOwn(value, name))
}
const MAX = (1n << 64n) - 1n
const SHA = /^sha256:[a-f0-9]{64}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function seq(value: unknown, zero: boolean): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)
    || value.length > 20) return fail("decode", "invalid_sequence", "Bad decimal cursor")
  const n = BigInt(value)
  if (n > MAX || !zero && n === 0n)
    return fail("decode", "invalid_sequence", "Cursor outside unsigned 64-bit range")
  return n
}
function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 256
    || [...value].some(char => {
      const n = char.codePointAt(0)!
      return n < 32 || n === 127 || n >= 128 && n <= 159
    })) return fail("configure", "invalid_argument", "Malformed View/conversation identity")
  return value
}
function utf8Size(value: string) {
  let size = 0
  for (const char of value) {
    const point = char.codePointAt(0)!
    size += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4
  }
  return size
}
/** Mirror the Server relay's fail-closed View ownership boundary. A nested
 * View identifier is not authority, even when the surrounding conversation
 * matches. Depth overflow is ambiguous and must never become a public event. */
function containsView(value: unknown, depth = 0): boolean {
  if (depth > 48) return true
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(item => containsView(item, depth + 1))
  return Object.entries(value).some(([key, item]) =>
    key === "viewId" || containsView(item, depth + 1))
}
function scoped(value: unknown, conversationId: string, viewId: string): boolean {
  const event = obj(value)
  if (!event || typeof event.type !== "string") return false
  if (event.type === "render")
    return keys(event, ["type", "conversationId", "viewId", "change"])
      && event.conversationId === conversationId && event.viewId === viewId
      && obj(event.change) !== null && !containsView(event.change)
  if (containsView(event)) return false
  if (event.conversationId === conversationId) return true
  return event.type === "activity" && obj(event.activity)?.conversationId === conversationId
}
type VerifiedPage = Readonly<{
  epoch: string; head: bigint; hasMore: boolean
  events: readonly { source: ClientDeliveryRecord; event: ClientEvent }[]
}>

/** Entire page is checked before one byte can reach the UI or ACK callback. */
async function verify(raw: unknown, after: bigint, pinnedEpoch: string | null,
  owner: { conversationId: string; viewId: string }, limit: number,
  digest: ClientDeliveryOptions["sha256"],
  decode: ClientDeliveryOptions["decode"],
  previousSource: Readonly<{ epoch: string | null; sequence: bigint | null }>,
): Promise<VerifiedPage> {
  const page = obj(raw)
  if (!page || !keys(page, [
    "streamEpoch", "headSequence", "nextSequence", "hasMore", "events",
  ]) || typeof page.streamEpoch !== "string" || !page.streamEpoch
    || page.streamEpoch.length > 256
    || pinnedEpoch !== null && page.streamEpoch !== pinnedEpoch
    || typeof page.hasMore !== "boolean" || !Array.isArray(page.events)
    || page.events.length > limit)
    return fail("read", "invalid_stream", "Invalid or changed delivery epoch")
  const head = seq(page.headSequence, true)
  const next = seq(page.nextSequence, false)
  if (head < after) return fail("read", "cursor_regression", "Head is behind applied cursor")
  const verified: { source: ClientDeliveryRecord; event: ClientEvent }[] = []
  const messages = new Set<string>()
  let lastSource: bigint | null = previousSource.sequence
  let sourceEpoch: string | null = previousSource.epoch
  let totalBytes = 0
  for (const input of page.events) {
    const row = obj(input)
    if (!row || !keys(row, [
      "sequence", "sourceId", "sourceSequence", "messageId", "bodyHash", "bodyJson",
    ])) return fail("read", "invalid_stream", "Malformed event envelope")
    const sequence = seq(row.sequence, false)
    const sourceSequence = seq(row.sourceSequence, false)
    if (sequence !== after + BigInt(verified.length) + 1n
      || typeof row.sourceId !== "string" || typeof row.messageId !== "string"
      || !UUID.test(row.messageId) || messages.has(row.messageId)
      || typeof row.bodyHash !== "string" || !SHA.test(row.bodyHash)
      || typeof row.bodyJson !== "string")
      return fail("read", "sequence_gap", "Delivery gap or invalid identity")
    const dot = row.sourceId.lastIndexOf(".")
    const origin = row.sourceId.slice(0, dot)
    if (dot < 0 || !UUID.test(origin)
      || row.sourceId !== origin + "." + sourceSequence.toString()
      || sourceEpoch !== null && sourceEpoch !== origin
      || lastSource !== null && sourceSequence <= lastSource)
      return fail("read", "invalid_source", "Backend source event regressed")
    sourceEpoch = origin
    lastSource = sourceSequence
    messages.add(row.messageId)
    totalBytes += utf8Size(row.bodyJson)
    if (totalBytes > 8 * 1024 * 1024 || utf8Size(row.bodyJson) > 1024 * 1024)
      return fail("read", "page_too_large", "Source exceeds verified byte limits")
    let result: string
    try { result = await digest(row.bodyJson) }
    catch { return fail("read", "integrity_unavailable", "Trusted SHA256 unavailable") }
    if (result !== row.bodyHash)
      return fail("read", "integrity_error", "Source body SHA256 mismatch")
    let decoded: unknown
    try { decoded = JSON.parse(row.bodyJson) }
    catch { return fail("read", "invalid_stream", "Source body is invalid JSON") }
    if (!scoped(decoded, owner.conversationId, owner.viewId))
      return fail("read", "permission_denied", "Source event does not belong to active View")
    let event: ClientEvent
    try { event = decode(decoded) }
    catch { return fail("read", "invalid_event", "Existing protocol decoder rejected source") }
    if (!scoped(event, owner.conversationId, owner.viewId))
      return fail("read", "permission_denied", "Decoder changed event owner")
    verified.push({ source: row as ClientDeliveryRecord, event })
  }
  const last = after + BigInt(verified.length)
  if (last > head || next !== last + 1n
    || page.hasMore !== (last < head) || page.hasMore && verified.length === 0)
    return fail("read", "invalid_stream", "Next sequence/head is not contiguous")
  return { epoch: page.streamEpoch, head, hasMore: page.hasMore, events: verified }
}

export function createVerifiedClientEventReplay(options: ClientDeliveryOptions) {
  if (!options || !obj(options) || typeof options.read !== "function"
    || typeof options.ack !== "function" || typeof options.sha256 !== "function"
    || typeof options.decode !== "function" || typeof options.apply !== "function")
    return fail("configure", "invalid_argument", "Read/ACK/hash/decode/apply required")
  const owner = { conversationId: id(options.conversationId), viewId: id(options.viewId) }
  const limit = options.limit ?? 128
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512)
    return fail("configure", "invalid_argument", "Page limit must be 1..512")
  let cursor = seq(options.after, true)
  let epoch = options.streamEpoch ?? null
  if (epoch !== null && (typeof epoch !== "string" || !epoch || epoch.length > 256)
    || cursor > 0n && epoch === null)
    return fail("configure", "invalid_argument", "Nonzero cursor requires pinned epoch")
  const hasSourceEpoch = options.sourceEpoch !== undefined
  const hasSourceSequence = options.sourceSequence !== undefined
  if (hasSourceEpoch !== hasSourceSequence || cursor > 0n && !hasSourceEpoch
    || cursor === 0n && hasSourceEpoch)
    return fail("configure", "invalid_argument", "Source checkpoint must match a nonzero ACK cursor")
  if (hasSourceEpoch && (typeof options.sourceEpoch !== "string"
    || !UUID.test(options.sourceEpoch)))
    return fail("configure", "invalid_argument", "Persisted Backend source epoch is invalid")
  const initialSourceSequence = hasSourceSequence ? seq(options.sourceSequence, false) : null
  let busy = false, blocked = false, closed = false
  let sourceEpoch: string | null = options.sourceEpoch ?? null
  let sourceSequence: bigint | null = initialSourceSequence
  return {
    /** Pull ONE bounded verified page; no automatic HTTP retry or Session event. */
    async pull() {
      if (closed) return fail("read", "closed", "Reader is closed")
      if (blocked) return fail("read", "reconcile_required",
        "Uncertain render/ACK requires native resync before creating new reader")
      if (busy) return fail("read", "busy", "Concurrent delivery read")
      busy = true
      try {
        const raw = await options.read({
          conversationId: owner.conversationId, after: cursor.toString(), limit,
        })
        const page = await verify(raw, cursor, epoch, owner, limit,
          options.sha256, options.decode, {
            epoch: sourceEpoch, sequence: sourceSequence,
          })
        if (closed) return fail("read", "closed", "View was released during delivery read")
        epoch = page.epoch
        for (const item of page.events) {
          if (closed) return fail("read", "closed", "View was released before delivery")
          // Rendering may have happened even when its Promise or ACK failed.
          // Never apply a duplicate until caller resyncs the native viewport.
          blocked = true
          await options.apply(item.event)
          if (closed) return fail("read", "closed", "View was released before delivery ACK")
          const receipt = obj(await options.ack({
            conversationId: owner.conversationId,
            sequence: item.source.sequence, bodyHash: item.source.bodyHash,
          }))
          if (!receipt || !keys(receipt, ["status", "cursor"])
            || receipt.status !== "cursor_applied"
            || receipt.cursor !== item.source.sequence)
            return fail("ack", "unknown_outcome", "ACK is not a persisted cursor proof")
          cursor = BigInt(item.source.sequence)
          const separator = item.source.sourceId.lastIndexOf(".")
          sourceEpoch = item.source.sourceId.slice(0, separator)
          sourceSequence = BigInt(item.source.sourceSequence)
          blocked = false
        }
        return { applied: page.events.length, hasMore: page.hasMore,
          headSequence: page.head.toString(), cursor: cursor.toString(), streamEpoch: epoch }
      } finally { busy = false }
    },
    /** Last proven ACK, not a speculative rendered sequence. */
    state() { return { cursor: cursor.toString(), streamEpoch: epoch,
      sourceEpoch, sourceSequence: sourceSequence?.toString() ?? null, blocked, busy, closed } },
    close() { closed = true },
  }
}
