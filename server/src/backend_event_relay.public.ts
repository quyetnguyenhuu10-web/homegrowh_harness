import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { DatabaseSync } from "node:sqlite"

/** Authenticated by the private ingress; never read these from event bodies. */
export type RelayPrincipal = Readonly<{ userId: string; clientId: string }>
export type RelayBackend = Readonly<{ backendId: string; apiUrl: string }>
export type RelayUser = Readonly<{
  userId: string
  clientIds: readonly string[]
  conversations: readonly Readonly<{ conversationId: string; backendId: string }>[]
}>
export type RelayOptions = Readonly<{
  dbFile: string
  /** Server-assigned Gateway→App epoch, pinned across database reopen. */
  streamEpoch: string
  backends: readonly RelayBackend[]
  users: readonly RelayUser[]
  /** Read-only immutable Server View-ID claim. Never infer a device from the event body.
   * Unclaimed or legacy Backend views MUST NOT reach any private client. */
  viewOwner?: (query: Readonly<{
    backendId: string; conversationId: string; viewId: string
  }>) => RelayPrincipal | null
}>
export type RelayDelivery = Readonly<{
  sequence: string
  sourceId: string
  sourceSequence: string
  messageId: string
  bodyHash: string
  bodyJson: string
}>
export type RelayRead = Readonly<{
  streamEpoch: string
  headSequence: string
  nextSequence: string
  hasMore: boolean
  events: readonly RelayDelivery[]
}>
/** Source proof is copied from an already verified native Backend journal row. */
export type RelaySourceProof = Readonly<{
  sourceEpoch: string
  sourceId: string
  sourceSequence: string
  messageId: string
  bodyHash: string
}>
export type RelaySendEvidence = Readonly<{
  /** Unknown is never negative execution proof or permission to retry Send. */
  state: "unknown" | "running" | "completed" | "failed" | "persisted"
  activity?: RelaySourceProof & Readonly<{ status: "running" | "completed" | "failed" }>
  persisted?: RelaySourceProof & Readonly<{ throughPosition: string }>
}>
/** Positive-only native inclusion proof; unknown is NEVER safe-to-retry. */
export type RelayDraftEvidence = Readonly<{
  state: "unknown" | "confirmed"
  confirmed?: RelaySourceProof
}>
/** Only a matching Native Request callback, not an HTTP enqueue ACK. */
export type RelayConfirmEvidence = Readonly<{
  state: "unknown" | "confirmed"
  confirmed?: RelaySourceProof & Readonly<{ sendId: string; nativeTurnId: string }>
}>
export type RelayCatchUp = Readonly<{
  backendId: string
  streamEpoch: string
  cursor: string
  headSequence: string
  pages: number
  received: number
  forwarded: number
  skipped: number
}>

export class BackendEventRelayFault extends Error {
  readonly source = "harness_server"
  readonly data: readonly unknown[] = []
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string, message: string) {
    super(message)
    this.name = "BackendEventRelayFault"
  }
}
function fail(operation: string, type: string, message: string): never {
  throw new BackendEventRelayFault(operation, type, message)
}

const MAX_SEQUENCE = (1n << 64n) - 1n
const MAX_BODY = 1024 * 1024
const MAX_RESPONSE = 16 * 1024 * 1024
const MAX_PAGES_PER_CATCH_UP = 256
const MAX_STORED_SOURCE = 100_000
const MAX_STORED_DELIVERIES = 100_000
const BACKEND_STREAM_ID = "chat-workspace"
const EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const BODY_HASH = /^sha256:[a-f0-9]{64}$/
const MAX_ID = 256

type Row = Record<string, unknown>
type SourceState = { stream_id: string; stream_epoch: string; cursor: string }
type ClientState = { head: string; ack: string; ack_hash: string | null }
type SourceEvent = Readonly<{
  id: string; sequence: string; messageId: string; bodyHash: string; bodyJson: string
}>
type SourcePage = Readonly<{
  streamId: string
  streamEpoch: string
  headSequence: string
  nextSequence: string
  hasMore: boolean
  events: readonly SourceEvent[]
}>
type VerifiedEvent = SourceEvent & Readonly<{
  conversationId: string | null
  /** Only an exact top-level native render event may possess a target view. */
  targetViewId: string | null
  hasSensitiveData: boolean
}>

function identifier(operation: string, value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID
    || [...value].some(character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))
    return fail(operation, "invalid_argument", label + " must be a bounded identifier")
  return value
}
function wellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}
function sequence(operation: string, raw: unknown, allowZero = true): bigint {
  if (typeof raw !== "string" || raw.length > 20 || !/^(0|[1-9][0-9]*)$/.test(raw))
    return fail(operation, "invalid_sequence", "Sequence must be canonical decimal text")
  const value = BigInt(raw)
  if (value > MAX_SEQUENCE || (!allowZero && value === 0n))
    return fail(operation, "invalid_sequence", "Sequence is outside uint64 range")
  return value
}
function seqKey(value: bigint): string { return value.toString().padStart(20, "0") }
function pair(a: string, b: string): string { return JSON.stringify([a, b]) }
function scope(userId: string, clientId: string, conversationId: string): string {
  return JSON.stringify([userId, clientId, conversationId])
}
function exactObject(input: unknown, operation: string): Row {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.getPrototypeOf(input) !== Object.prototype)
    return fail(operation, "invalid_argument", "Expected an ordinary JSON object")
  return input as Row
}
function sha(value: string): string {
  return "sha256:" + createHash("sha256").update(value, "utf8").digest("hex")
}
function endpoint(apiUrl: unknown): string {
  if (typeof apiUrl !== "string" || apiUrl.length > 2048)
    return fail("configure", "invalid_argument", "Backend URL must come from trusted config")
  let url: URL
  try { url = new URL(apiUrl) }
  catch { return fail("configure", "invalid_argument", "Backend URL is invalid") }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port
    || url.username || url.password || url.search || url.hash
    || !/^\/[a-f0-9]{48}\/api$/.test(url.pathname) || apiUrl !== url.href)
    return fail("configure", "invalid_argument", "Backend URL is not private loopback bearer API")
  return new URL("events-after", url).href
}
function boundLimit(value: unknown, operation = "read"): number {
  if (value === undefined) return 64
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 512)
    return fail(operation, "invalid_argument", "Event limit must be 1..512")
  return value
}
function sensitive(value: unknown, depth = 0): boolean {
  if (depth > 48) return true
  if (typeof value === "string")
    return /https?:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\//i.test(value)
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(item => sensitive(item, depth + 1))
  return Object.entries(value as Row).some(([key, item]) =>
    /^(authorization|hostAuthorization|apiKey|accessToken|refreshToken|password|secret|modelGrant)$/i
      .test(key) || sensitive(item, depth + 1))
}
function containsView(value: unknown, depth = 0): boolean {
  if (depth > 48) return true
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(item => containsView(item, depth + 1))
  return Object.entries(value as Row).some(([key, item]) =>
    key === "viewId" || containsView(item, depth + 1))
}
function verifiedPage(raw: unknown, cursor: bigint, previousEpoch: string | null): {
  page: SourcePage; head: bigint; next: bigint; events: VerifiedEvent[]
} {
  const page = exactObject(raw, "decode")
  if (Object.keys(page).length !== 6
    || !["streamId", "streamEpoch", "headSequence", "nextSequence", "hasMore", "events"]
      .every(key => Object.hasOwn(page, key))
    || page.streamId !== BACKEND_STREAM_ID
    || typeof page.streamEpoch !== "string" || !EPOCH.test(page.streamEpoch)
    || typeof page.hasMore !== "boolean" || !Array.isArray(page.events)
    || page.events.length > 512)
    return fail("decode", "invalid_backend_stream", "Backend event page has invalid stream metadata")
  if (previousEpoch !== null && previousEpoch !== page.streamEpoch)
    return fail("decode", "epoch_mismatch", "Backend source epoch changed across journal recovery")
  const head = sequence("decode", page.headSequence)
  const next = sequence("decode", page.nextSequence, false)
  if (head < cursor) return fail("decode", "cursor_regression", "Backend head moved behind applied cursor")
  const rows: VerifiedEvent[] = []
  const seenMessageIds = new Set<string>()
  for (const input of page.events) {
    const event = exactObject(input, "decode")
    if (Object.keys(event).length !== 5
      || !["id", "sequence", "messageId", "bodyHash", "bodyJson"]
        .every(key => Object.hasOwn(event, key)))
      return fail("decode", "invalid_backend_stream", "Backend event has unexpected fields")
    const index = sequence("decode", event.sequence, false)
    if (index !== cursor + BigInt(rows.length) + 1n)
      return fail("decode", "sequence_gap", "Backend replay must be exactly contiguous")
    if (index > head)
      return fail("decode", "sequence_gap", "Backend event exceeds declared head")
    if (event.id !== page.streamEpoch + "." + index.toString()
      || typeof event.messageId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        .test(event.messageId) || seenMessageIds.has(event.messageId)
      || typeof event.bodyHash !== "string" || !BODY_HASH.test(event.bodyHash)
      || typeof event.bodyJson !== "string"
      || Buffer.byteLength(event.bodyJson, "utf8") > MAX_BODY)
      return fail("decode", "invalid_backend_stream", "Backend event identity or body is invalid")
    if (sha(event.bodyJson) !== event.bodyHash)
      return fail("decode", "integrity_error", "Backend event SHA-256 bodyHash mismatch")
    seenMessageIds.add(event.messageId)
    let body: Row
    try { body = exactObject(JSON.parse(event.bodyJson), "decode") }
    catch { return fail("decode", "invalid_backend_stream", "Backend event body must be JSON object") }
    // The Backend's original render event is view-scoped. A viewId appearing
    // inside a nested payload or a non-render event is NOT authorization.
    const hasView = containsView(body) || body.type === "render"
    const fields = Object.keys(body)
    const validView = body.type === "render" && fields.length === 4
      && ["type", "conversationId", "viewId", "change"]
        .every(field => Object.hasOwn(body, field))
      && typeof body.viewId === "string" && body.viewId.length > 0
      && body.viewId.length <= MAX_ID && !body.viewId.includes("\0")
      && wellFormedUtf16(body.viewId) && !containsView(body.change)
      && body.change !== null && typeof body.change === "object"
    const conversationId = (!hasView || validView)
      && typeof body.conversationId === "string"
      && body.conversationId.length > 0 && body.conversationId.length <= MAX_ID
      && !body.conversationId.includes("\0") && wellFormedUtf16(body.conversationId)
      ? body.conversationId : null
    rows.push({
      id: event.id as string, sequence: event.sequence as string,
      messageId: event.messageId, bodyHash: event.bodyHash, bodyJson: event.bodyJson,
      conversationId,
      targetViewId: validView ? body.viewId as string : null,
      hasSensitiveData: sensitive(body),
    })
  }
  const last = cursor + BigInt(rows.length)
  if (next !== last + 1n || (page.hasMore !== (last < head))
    || (page.hasMore && rows.length === 0))
    return fail("decode", "sequence_gap", "Backend page cursor/head is inconsistent")
  return { page: page as SourcePage, head, next, events: rows }
}

/**
 * V0 authoritative Backend→Gateway→App replay projection.
 *
 * Source cursor, exact source record, every authorized client outbox and
 * client head are persisted together in ONE SQLite FULL transaction.
 * No Send/Stop HTTP method is ever invoked here, and no Session state is
 * inferred from a control command acknowledgement.
 *
 * Bounded retention is fail-closed (100k source and 100k delivery records,
 * <= 1 MiB/event, <= 16 MiB/HTTP page, SQLite max_page_count); no silent GC
 * without an explicit snapshot/retention protocol.
 */
export function openBackendEventRelay(options: RelayOptions) {
  if (!options || typeof options !== "object" || typeof options.dbFile !== "string"
    || !isAbsolute(options.dbFile) || options.dbFile.includes("\0"))
    return fail("open", "invalid_argument", "Relay requires trusted absolute SQLite path")
  const streamEpoch = identifier("open", options.streamEpoch, "streamEpoch")
  if (!Array.isArray(options.backends) || options.backends.length === 0
    || !Array.isArray(options.users) || options.users.length === 0)
    return fail("open", "invalid_argument", "Trusted backends and user map are required")
  if (options.viewOwner !== undefined && typeof options.viewOwner !== "function")
    return fail("open", "invalid_argument", "View authorization must be a trusted callback")
  const backends = new Map<string, string>()
  for (const item of options.backends) {
    const backendId = identifier("configure", item?.backendId, "backendId")
    if (backends.has(backendId))
      return fail("configure", "duplicate_identity", "Duplicate backend owner")
    backends.set(backendId, endpoint(item.apiUrl))
  }
  const authorized = new Map<string, {
    clients: Set<string>; conversations: Map<string, string>
  }>()
  const recipients = new Map<string, readonly { userId: string; clientId: string }[]>()
  const ownerOf = new Map<string, string>()
  for (const user of options.users) {
    const userId = identifier("configure", user?.userId, "userId")
    if (authorized.has(userId) || !Array.isArray(user.clientIds)
      || user.clientIds.length === 0 || !Array.isArray(user.conversations)
      || user.conversations.length === 0)
      return fail("configure", "invalid_argument", "Invalid or duplicate user owner")
    const clients = new Set<string>()
    for (const raw of user.clientIds) {
      const clientId = identifier("configure", raw, "clientId")
      if (clients.has(clientId))
        return fail("configure", "duplicate_identity", "Client ID repeats within one user")
      clients.add(clientId)
    }
    const conversations = new Map<string, string>()
    for (const entry of user.conversations) {
      const conversationId = identifier("configure", entry?.conversationId, "conversationId")
      const backendId = identifier("configure", entry?.backendId, "backendId")
      if (!backends.has(backendId) || conversations.has(conversationId))
        return fail("configure", "invalid_argument", "Conversation has no unique configured backend")
      const key = pair(backendId, conversationId)
      const prior = ownerOf.get(key)
      if (prior && prior !== userId)
        return fail("configure", "tenant_collision",
          "Two users cannot own the same backend conversation")
      ownerOf.set(key, userId)
      conversations.set(conversationId, backendId)
      recipients.set(key, [...clients].map(clientId => ({ userId, clientId })))
    }
    authorized.set(userId, { clients, conversations })
  }
  // Rebinding an existing journal to another identity map could expose old
  // outbox rows across users; pin a deterministic policy fingerprint.
  const normalized = [...authorized].map(([userId, user]) => ({
    userId, clients: [...user.clients].sort(),
    conversations: [...user.conversations].sort(([a], [b]) => a.localeCompare(b)),
  })).sort((a, b) => a.userId.localeCompare(b.userId))
  const fingerprint = sha(JSON.stringify({ streamEpoch, backends: [...backends.keys()].sort(),
    users: normalized }))
  /** Uses only server-owned immutable view registry and configured recipients.
   * Cross-device View IDs never authorize a second device, including replay. */
  function eligibleRecipients(backendId: string, event: VerifiedEvent): readonly RelayPrincipal[] {
    const conversationId = event.conversationId
    if (!conversationId) return []
    const all = recipients.get(pair(backendId, conversationId)) ?? []
    if (!event.targetViewId) return all
    if (!options.viewOwner) return []
    const bound = options.viewOwner({
      backendId, conversationId, viewId: event.targetViewId,
    })
    if (!bound || typeof bound.userId !== "string" || typeof bound.clientId !== "string")
      return []
    return all.filter(candidate =>
      candidate.userId === bound.userId && candidate.clientId === bound.clientId)
  }

  mkdirSync(dirname(options.dbFile), { recursive: true })
  const db = new DatabaseSync(options.dbFile, { timeout: 5000 })
  let closed = false
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;"
      + " PRAGMA foreign_keys=ON; PRAGMA max_page_count=65536;")
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
    if (version !== 0 && version !== 1)
      fail("open", "schema_mismatch", "Unsupported relay SQLite schema")
    db.exec([
      "CREATE TABLE IF NOT EXISTS relay_metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS source_state (backend_id TEXT PRIMARY KEY,"
        + " stream_id TEXT NOT NULL, stream_epoch TEXT NOT NULL, cursor TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS source_event (backend_id TEXT NOT NULL, seq TEXT NOT NULL,"
        + " source_id TEXT NOT NULL, message_id TEXT NOT NULL, body_hash TEXT NOT NULL,"
        + " body_json TEXT NOT NULL, PRIMARY KEY(backend_id,seq),"
        + " UNIQUE(backend_id,message_id))",
      "CREATE TABLE IF NOT EXISTS client_state (scope_key TEXT PRIMARY KEY,"
        + " head TEXT NOT NULL, ack TEXT NOT NULL, ack_hash TEXT)",
      "CREATE TABLE IF NOT EXISTS delivery (scope_key TEXT NOT NULL, seq TEXT NOT NULL,"
        + " source_backend TEXT NOT NULL, source_seq TEXT NOT NULL,"
        + " source_id TEXT NOT NULL, message_id TEXT NOT NULL,"
        + " body_hash TEXT NOT NULL, body_json TEXT NOT NULL,"
        + " PRIMARY KEY(scope_key,seq),"
        + " UNIQUE(scope_key,source_backend,source_seq))",
      "PRAGMA user_version=1",
    ].join(";") + ";")
    const stored = db.prepare("SELECT value FROM relay_metadata WHERE name='policy'")
      .get() as { value: string } | undefined
    if (stored && stored.value !== fingerprint)
      fail("open", "owner_mismatch", "Trusted relay identity mapping differs from durable owner")
    if (!stored)
      db.prepare("INSERT INTO relay_metadata(name,value) VALUES ('policy',?)").run(fingerprint)
  } catch (cause) {
    db.close()
    throw cause
  }

  const ongoing = new Map<string, Promise<RelayCatchUp>>()
  function live(operation: string) {
    if (closed) fail(operation, "closed", "Event relay has been closed")
  }
  function transaction<T>(run: () => T): T {
    live("commit")
    db.exec("BEGIN IMMEDIATE")
    try {
      const value = run()
      db.exec("COMMIT")
      return value
    } catch (cause) {
      db.exec("ROLLBACK")
      throw cause
    }
  }
  function sourceState(backendId: string): SourceState | null {
    return (db.prepare("SELECT stream_id,stream_epoch,cursor FROM source_state WHERE backend_id=?")
      .get(backendId) as SourceState | undefined) ?? null
  }
  function clientState(key: string): ClientState {
    return (db.prepare("SELECT head,ack,ack_hash FROM client_state WHERE scope_key=?")
      .get(key) as ClientState | undefined)
      ?? { head: "0", ack: "0", ack_hash: null }
  }
  /** No client principal is accepted: backend and conversation come from trusted server config. */
  function knownSendScope(input: unknown): {
    backendId: string; conversationId: string; sendId: string
  } {
    live("send_evidence")
    const request = exactObject(input, "send_evidence")
    if (Object.keys(request).length !== 3
      || !["backendId", "conversationId", "sendId"].every(key => Object.hasOwn(request, key)))
      return fail("send_evidence", "invalid_argument", "Expected exact Send evidence lookup fields")
    const backendId = identifier("send_evidence", request.backendId, "backendId")
    const conversationId = identifier("send_evidence", request.conversationId, "conversationId")
    const sendId = identifier("send_evidence", request.sendId, "sendId")
    if (!backends.has(backendId) || !ownerOf.has(pair(backendId, conversationId)))
      return fail("send_evidence", "permission_denied", "Unknown configured Backend conversation owner")
    return { backendId, conversationId, sendId }
  }
  function knownDraftScope(input: unknown): {
    backendId: string; conversationId: string; draftId: string
  } {
    live("draft_evidence")
    const request = exactObject(input, "draft_evidence")
    if (Object.keys(request).length !== 3
      || !["backendId", "conversationId", "draftId"].every(key => Object.hasOwn(request, key)))
      return fail("draft_evidence", "invalid_argument", "Expected exact Draft evidence lookup fields")
    const backendId = identifier("draft_evidence", request.backendId, "backendId")
    const conversationId = identifier("draft_evidence", request.conversationId, "conversationId")
    const draftId = identifier("draft_evidence", request.draftId, "draftId")
    if (Buffer.byteLength(draftId, "utf8") > 256 || !wellFormedUtf16(draftId))
      return fail("draft_evidence", "invalid_argument", "Draft ID has invalid UTF-8 identity")
    if (!backends.has(backendId) || !ownerOf.has(pair(backendId, conversationId)))
      return fail("draft_evidence", "permission_denied", "Unknown configured Backend conversation owner")
    return { backendId, conversationId, draftId }
  }
  function authorizedScope(principal: RelayPrincipal, conversationId: unknown): string {
    live("authorize")
    const userId = identifier("authorize", principal?.userId, "userId")
    const clientId = identifier("authorize", principal?.clientId, "clientId")
    const conversation = identifier("authorize", conversationId, "conversationId")
    const user = authorized.get(userId)
    if (!user || !user.clients.has(clientId) || !user.conversations.has(conversation))
      return fail("authorize", "permission_denied", "Client does not own conversation")
    return scope(userId, clientId, conversation)
  }
  function storePage(backendId: string,
    expectedCursor: bigint,
    result: ReturnType<typeof verifiedPage>,
  ): { forwarded: number; skipped: number } {
    return transaction(() => {
      const previous = sourceState(backendId)
      if (previous && (previous.stream_id !== result.page.streamId
        || previous.stream_epoch !== result.page.streamEpoch
        || sequence("commit", previous.cursor) !== expectedCursor)
        || !previous && expectedCursor !== 0n)
        return fail("commit", "cursor_mismatch", "Backend source owner/cursor changed during fetch")
      if (!previous) {
        db.prepare("INSERT INTO source_state(backend_id,stream_id,stream_epoch,cursor)"
          + " VALUES (?,?,?,?)").run(backendId, result.page.streamId,
          result.page.streamEpoch, expectedCursor.toString())
      }
      const sourceCount = (db.prepare("SELECT COUNT(*) AS n FROM source_event")
        .get() as { n: number }).n
      const deliveryCount = (db.prepare("SELECT COUNT(*) AS n FROM delivery")
        .get() as { n: number }).n
      let projected = 0
      for (const event of result.events) {
        projected += eligibleRecipients(backendId, event).length
      }
      if (sourceCount + result.events.length > MAX_STORED_SOURCE
        || deliveryCount + projected > MAX_STORED_DELIVERIES)
        return fail("commit", "retention_full",
          "Durable event retention limit reached; explicit safe retention is required")
      let forwarded = 0
      let skipped = 0
      for (const event of result.events) {
        db.prepare("INSERT INTO source_event"
          + "(backend_id,seq,source_id,message_id,body_hash,body_json)"
          + " VALUES (?,?,?,?,?,?)").run(
          backendId, seqKey(BigInt(event.sequence)), event.id, event.messageId,
          event.bodyHash, event.bodyJson)
        const conversationId = event.conversationId
        const matched = eligibleRecipients(backendId, event)
        if (matched.length === 0) skipped++
        if (!conversationId) continue
        if (matched.length && event.hasSensitiveData)
          return fail("commit", "sensitive_event",
            "Backend event contains non-forwardable authorization data")
        for (const recipient of matched) {
          const key = scope(recipient.userId, recipient.clientId, conversationId)
          const prior = clientState(key)
          const head = sequence("commit", prior.head)
          if (head >= MAX_SEQUENCE)
            return fail("commit", "sequence_exhausted", "Client delivery sequence exhausted")
          const next = head + 1n
          db.prepare("INSERT INTO client_state(scope_key,head,ack,ack_hash)"
            + " VALUES (?,?,?,NULL) ON CONFLICT(scope_key)"
            + " DO UPDATE SET head=excluded.head").run(key, next.toString(), prior.ack)
          db.prepare("INSERT INTO delivery(scope_key,seq,source_backend,source_seq,"
            + "source_id,message_id,body_hash,body_json) VALUES (?,?,?,?,?,?,?,?)").run(
            key, seqKey(next), backendId, seqKey(BigInt(event.sequence)),
            event.id, event.messageId, event.bodyHash, event.bodyJson)
          forwarded++
        }
      }
      db.prepare("UPDATE source_state SET cursor=? WHERE backend_id=?")
        .run((result.next - 1n).toString(), backendId)
      return { forwarded, skipped }
    })
  }
  async function fetchPage(endpointUrl: string, after: string): Promise<unknown> {
    const url = new URL(endpointUrl)
    url.searchParams.set("after", after)
    url.searchParams.set("limit", "512")
    let response: Response
    try {
      response = await fetch(url, { method: "GET", redirect: "error",
        cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(10_000) })
    } catch {
      return fail("catch_up", "upstream_unavailable", "Backend event read is unavailable")
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined)
      if (response.status === 400 || response.status === 409)
        return fail("catch_up", "cursor_rejected",
          "Backend replay rejected the persisted source cursor")
      return fail("catch_up", "upstream_unavailable",
        "Backend refused read-only replay; cursor remains unchanged")
    }
    if (!/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel().catch(() => undefined)
      return fail("catch_up", "invalid_backend_stream", "Backend replay media type mismatch")
    }
    const reader = response.body?.getReader()
    if (!reader)
      return fail("catch_up", "invalid_backend_stream", "Backend replay body is absent")
    const parts: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_RESPONSE) {
          await reader.cancel()
          return fail("catch_up", "response_too_large", "Backend replay response exceeds bounded page")
        }
        parts.push(value)
      }
    } catch {
      return fail("catch_up", "upstream_unavailable", "Backend replay response was interrupted")
    } finally { reader.releaseLock() }
    try {
      return JSON.parse(Buffer.concat(parts.map(value => Buffer.from(value)), total).toString("utf8"))
    } catch {
      return fail("catch_up", "invalid_backend_stream", "Backend replay response is not JSON")
    }
  }
  async function catchUpBackend(backendId: string): Promise<RelayCatchUp> {
    live("catch_up")
    const endpointUrl = backends.get(backendId)
    if (!endpointUrl) return fail("catch_up", "permission_denied", "Unknown server backend owner")
    let pages = 0, received = 0, forwarded = 0, skipped = 0
    let headSequence = "0"
    while (pages < MAX_PAGES_PER_CATCH_UP) {
      live("catch_up")
      const prior = sourceState(backendId)
      const current = sequence("catch_up", prior?.cursor ?? "0")
      const after = prior ? prior.stream_epoch + "." + current.toString() : "0"
      const result = verifiedPage(await fetchPage(endpointUrl, after), current,
        prior?.stream_epoch ?? null)
      const settled = storePage(backendId, current, result)
      pages++
      received += result.events.length
      forwarded += settled.forwarded
      skipped += settled.skipped
      headSequence = result.head.toString()
      if (!result.page.hasMore)
        return { backendId, streamEpoch: result.page.streamEpoch,
          cursor: (result.next - 1n).toString(), headSequence,
          pages, received, forwarded, skipped }
    }
    return fail("catch_up", "page_limit",
      "Backend replay exceeded bounded catch-up pages; explicit continuation required")
  }
  /** Verifies the WHOLE persisted source chain before returning any match.
   * For a particular confirmation, the matching requestId must be the
   * *internal* Gateway->Backend ID from its immutable forwarding receipt.
   * A legacy uncorrelated draft_confirmed can never satisfy that query. */
  function scanNativeDraft(
    input: Readonly<{ backendId: string; conversationId: string; draftId: string }>,
    confirmRequestId?: string,
  ): Readonly<{ state: "unknown" | "confirmed"; confirmed?: RelaySourceProof
    & Readonly<{ sendId?: string; nativeTurnId?: string }> }> {
      const { backendId, conversationId, draftId } = knownDraftScope(input)
      const source = sourceState(backendId)
      if (!source) return { state: "unknown" }
      if (source.stream_id !== BACKEND_STREAM_ID || !EPOCH.test(source.stream_epoch))
        return fail("draft_evidence", "integrity_error", "Persisted Backend source identity is invalid")
      const cursor = sequence("draft_evidence", source.cursor)
      let expected = cursor
      let confirmed: RelaySourceProof
        & Readonly<{ sendId?: string; nativeTurnId?: string }> | undefined
      const rows = db.prepare("SELECT seq,source_id,message_id,body_hash,body_json"
        + " FROM source_event WHERE backend_id=? ORDER BY seq DESC LIMIT ?")
        .iterate(backendId, MAX_STORED_SOURCE) as Iterable<{
          seq: string; source_id: string; message_id: string;
          body_hash: string; body_json: string
        }>
      for (const row of rows) {
        if (typeof row.seq !== "string" || !/^[0-9]{20}$/.test(row.seq))
          return fail("draft_evidence", "integrity_error", "Stored Backend source sequence is malformed")
        const current = BigInt(row.seq)
        if (current !== expected || current === 0n
          || row.source_id !== source.stream_epoch + "." + current.toString()
          || typeof row.message_id !== "string" || !EPOCH.test(row.message_id)
          || typeof row.body_hash !== "string" || !BODY_HASH.test(row.body_hash)
          || typeof row.body_json !== "string"
          || Buffer.byteLength(row.body_json, "utf8") > MAX_BODY
          || sha(row.body_json) !== row.body_hash)
          return fail("draft_evidence", "integrity_error", "Stored Backend source proof is invalid")
        expected = current - 1n
        let parsed: unknown
        try { parsed = JSON.parse(row.body_json) }
        catch { return fail("draft_evidence", "integrity_error", "Stored Backend source body is not JSON") }
        if (confirmed || !parsed || typeof parsed !== "object" || Array.isArray(parsed)
          || Object.getPrototypeOf(parsed) !== Object.prototype
          || containsView(parsed) || sensitive(parsed)) continue
        const event = parsed as Row
        const keys = Object.keys(event)
        const withInclusion = keys.length === 4
          && ["type", "conversationId", "draft", "inclusion"]
            .every(key => Object.hasOwn(event, key))
        const legacy = keys.length === 3
          && ["type", "conversationId", "draft"].every(key => Object.hasOwn(event, key))
        if (event.type !== "draft_confirmed" || event.conversationId !== conversationId
          || (!legacy && !withInclusion) || (confirmRequestId && !withInclusion))
          continue
        const nested = event.draft
        if (!nested || typeof nested !== "object" || Array.isArray(nested)
          || Object.getPrototypeOf(nested) !== Object.prototype) continue
        const draft = nested as Row
        if (Object.keys(draft).length !== 3
          || !["id", "conversationId", "text"].every(key => Object.hasOwn(draft, key))
          || draft.id !== draftId || draft.conversationId !== conversationId
          || typeof draft.text !== "string" || !draft.text.trim()
          || draft.text.includes("\0") || Buffer.byteLength(draft.text, "utf8") > 65536
          || !wellFormedUtf16(draft.text))
          continue
        let inclusion: { sendId: string; nativeTurnId: string } | null = null
        if (withInclusion) {
          if (!event.inclusion || typeof event.inclusion !== "object"
            || Array.isArray(event.inclusion)
            || Object.getPrototypeOf(event.inclusion) !== Object.prototype)
            continue
          const nativeProof = event.inclusion as Row
          if (Object.keys(nativeProof).length !== 3
            || !["confirmRequestId", "sendId", "nativeTurnId"]
              .every(key => Object.hasOwn(nativeProof, key))
            || typeof nativeProof.confirmRequestId !== "string"
            || !nativeProof.confirmRequestId || nativeProof.confirmRequestId.length > MAX_ID
            || !wellFormedUtf16(nativeProof.confirmRequestId)
            || typeof nativeProof.sendId !== "string" || !nativeProof.sendId
            || nativeProof.sendId.length > MAX_ID || !wellFormedUtf16(nativeProof.sendId)
            || typeof nativeProof.nativeTurnId !== "string"
            || !/^(0|[1-9][0-9]*)$/.test(nativeProof.nativeTurnId)
            || nativeProof.nativeTurnId.length > 20
            || (confirmRequestId !== undefined
              && nativeProof.confirmRequestId !== confirmRequestId))
            continue
          inclusion = { sendId: nativeProof.sendId, nativeTurnId: nativeProof.nativeTurnId }
        }
        // Legacy events retain historical diagnostic value, but only the
        // native-correlated inclusion object proves one concrete request.
        confirmed = {
          sourceEpoch: source.stream_epoch, sourceId: row.source_id,
          sourceSequence: current.toString(), messageId: row.message_id,
          bodyHash: row.body_hash,
          ...(inclusion ? inclusion : {}),
        }
      }
      if (expected !== 0n)
        return fail("draft_evidence", "integrity_error", "Persisted Backend source history has a gap")
      return confirmed ? { state: "confirmed", confirmed } : { state: "unknown" }
  }
  return {
    /** Source-backed diagnostic, including old uncorrelated Native events. */
    draftEvidence(input: Readonly<{
      backendId: string; conversationId: string; draftId: string
    }>): RelayDraftEvidence {
      const evidence = scanNativeDraft(input)
      if (evidence.state !== "confirmed" || !evidence.confirmed)
        return { state: "unknown" }
      const proof = evidence.confirmed
      return { state: "confirmed", confirmed: {
        sourceEpoch: proof.sourceEpoch, sourceId: proof.sourceId,
        sourceSequence: proof.sourceSequence, messageId: proof.messageId,
        bodyHash: proof.bodyHash,
      } }
    },
    /** Exact confirmation request correlation after Native Request proof. */
    confirmEvidence(input: Readonly<{
      backendId: string; conversationId: string; draftId: string; confirmRequestId: string
    }>): RelayConfirmEvidence {
      const request = exactObject(input, "confirm_evidence")
      if (Object.keys(request).length !== 4
        || !["backendId", "conversationId", "draftId", "confirmRequestId"]
          .every(key => Object.hasOwn(request, key)))
        return fail("confirm_evidence", "invalid_argument",
          "Expected exact native confirmation evidence query")
      const confirmRequestId = identifier("confirm_evidence",
        request.confirmRequestId, "confirmRequestId")
      if (!wellFormedUtf16(confirmRequestId))
        return fail("confirm_evidence", "invalid_argument",
          "Confirmation request identifier is not well-formed UTF-16")
      const evidence = scanNativeDraft({
        backendId: request.backendId as string,
        conversationId: request.conversationId as string,
        draftId: request.draftId as string,
      }, confirmRequestId)
      if (evidence.state !== "confirmed" || !evidence.confirmed
        || typeof evidence.confirmed.sendId !== "string"
        || typeof evidence.confirmed.nativeTurnId !== "string")
        return { state: "unknown" }
      return { state: "confirmed", confirmed: {
        sourceEpoch: evidence.confirmed.sourceEpoch,
        sourceId: evidence.confirmed.sourceId,
        sourceSequence: evidence.confirmed.sourceSequence,
        messageId: evidence.confirmed.messageId,
        bodyHash: evidence.confirmed.bodyHash,
        sendId: evidence.confirmed.sendId,
        nativeTurnId: evidence.confirmed.nativeTurnId,
      } }
    },
    /**
     * Read-only diagnostic against the journal's persisted verified source.
     * It never calls Backend, changes cursors/ACKs or settles a native Send.
     * Source records are capped at MAX_STORED_SOURCE globally. Iterating one
     * row at a time also bounds peak memory independent of event count.
     */
    sendEvidence(input: Readonly<{
      backendId: string; conversationId: string; sendId: string
    }>): RelaySendEvidence {
      const { backendId, conversationId, sendId } = knownSendScope(input)
      const source = sourceState(backendId)
      if (!source) return { state: "unknown" }
      if (source.stream_id !== BACKEND_STREAM_ID || !EPOCH.test(source.stream_epoch))
        return fail("send_evidence", "integrity_error", "Persisted source stream identity is invalid")
      const cursor = sequence("send_evidence", source.cursor)
      let activity: RelaySendEvidence["activity"]
      let persisted: RelaySendEvidence["persisted"]
      const rows = db.prepare("SELECT seq,source_id,message_id,body_hash,body_json"
        + " FROM source_event WHERE backend_id=? ORDER BY seq DESC LIMIT ?")
        .iterate(backendId, MAX_STORED_SOURCE) as Iterable<{
          seq: string; source_id: string; message_id: string;
          body_hash: string; body_json: string
        }>
      for (const row of rows) {
        if (typeof row.seq !== "string" || !/^[0-9]{20}$/.test(row.seq))
          return fail("send_evidence", "integrity_error", "Stored source sequence is malformed")
        const current = BigInt(row.seq)
        if (current === 0n || current > cursor
          || row.source_id !== source.stream_epoch + "." + current.toString()
          || typeof row.message_id !== "string" || !EPOCH.test(row.message_id)
          || typeof row.body_hash !== "string" || !BODY_HASH.test(row.body_hash)
          || typeof row.body_json !== "string"
          || Buffer.byteLength(row.body_json, "utf8") > MAX_BODY
          || sha(row.body_json) !== row.body_hash)
          return fail("send_evidence", "integrity_error", "Stored Backend source proof is invalid")
        let parsed: unknown
        try { parsed = JSON.parse(row.body_json) }
        catch { return fail("send_evidence", "integrity_error", "Stored Backend source body is not JSON") }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
          || Object.getPrototypeOf(parsed) !== Object.prototype
          || containsView(parsed) || sensitive(parsed)) continue
        const event = parsed as Row
        const proof: RelaySourceProof = {
          sourceEpoch: source.stream_epoch, sourceId: row.source_id,
          sourceSequence: current.toString(), messageId: row.message_id,
          bodyHash: row.body_hash,
        }
        if (!persisted && event.type === "send_persisted") {
          const keys = Object.keys(event)
          if ((keys.length === 4 || keys.length === 5)
            && keys.every(key => ["type", "conversationId", "sendId", "throughPosition", "rating"].includes(key))
            && event.conversationId === conversationId && event.sendId === sendId
            && typeof event.throughPosition === "string"
            && /^(0|[1-9][0-9]*)$/.test(event.throughPosition)
            && event.throughPosition.length <= 20
            && BigInt(event.throughPosition) <= MAX_SEQUENCE
            && (event.rating === undefined || event.rating === null
              || event.rating === "like" || event.rating === "dislike"))
            persisted = { ...proof, throughPosition: event.throughPosition }
        }
        if (!activity && event.type === "activity"
          && Object.keys(event).length === 2 && Object.hasOwn(event, "activity")
          && event.activity && typeof event.activity === "object"
          && !Array.isArray(event.activity)) {
          const details = event.activity as Row
          if (Object.keys(details).every(key => ["conversationId", "sendId", "status",
            "retractUserMessage", "startedAtMs", "prompt", "pauseState"].includes(key))
            && details.conversationId === conversationId && details.sendId === sendId
            && (details.status === "running" || details.status === "completed"
              || details.status === "failed")
            && (details.retractUserMessage === undefined || details.retractUserMessage === true)
            && (details.startedAtMs === undefined
              || typeof details.startedAtMs === "number" && Number.isFinite(details.startedAtMs))
            && (details.prompt === undefined || typeof details.prompt === "string")
            && (details.pauseState === undefined || details.pauseState === "pausing"
              || details.pauseState === "paused" || details.pauseState === "resuming"))
            activity = { ...proof, status: details.status }
        }
        if (activity && persisted) break
      }
      return { state: persisted ? "persisted" : activity?.status ?? "unknown",
        ...(activity ? { activity } : {}), ...(persisted ? { persisted } : {}) }
    },
    /** Exactly one in-flight fetch loop per backend within this process. */
    catchUp(backendId: string): Promise<RelayCatchUp> {
      live("catch_up")
      identifier("catch_up", backendId, "backendId")
      const existing = ongoing.get(backendId)
      if (existing) return existing
      const task = catchUpBackend(backendId)
      ongoing.set(backendId, task)
      void task.finally(() => {
        if (ongoing.get(backendId) === task) ongoing.delete(backendId)
      }).catch(() => undefined)
      return task
    },
    /** Read-only. A client may only see its own immutable delivery stream. */
    read(principal: RelayPrincipal, request: Readonly<{
      conversationId: string; after?: string; limit?: number
    }>): RelayRead {
      const key = authorizedScope(principal, request?.conversationId)
      const max = boundLimit(request?.limit)
      const state = clientState(key)
      const ack = sequence("read", state.ack)
      const after = sequence("read", request?.after ?? state.ack)
      const head = sequence("read", state.head)
      if (after < ack)
        return fail("read", "cursor_regression", "Read cursor precedes acknowledged delivery")
      if (after > head)
        return fail("read", "future_cursor", "Read cursor exceeds this client's delivered head")
      const rows = db.prepare("SELECT seq,source_seq,source_id,message_id,body_hash,body_json"
        + " FROM delivery WHERE scope_key=? AND seq>? ORDER BY seq LIMIT ?")
        .all(key, seqKey(after), max) as ({
          seq: string; source_seq: string; source_id: string; message_id: string;
          body_hash: string; body_json: string
        })[]
      const events = rows.map(row => ({
        sequence: BigInt(row.seq).toString(),
        sourceId: row.source_id, sourceSequence: BigInt(row.source_seq).toString(),
        messageId: row.message_id, bodyHash: row.body_hash, bodyJson: row.body_json,
      }))
      const last = events.length ? BigInt(events[events.length - 1]!.sequence) : after
      return { streamEpoch, headSequence: head.toString(),
        nextSequence: (last + 1n).toString(), hasMore: last < head, events }
    },
    /** ACK only the next applied delivery and exact hash, never a gap. */
    ack(principal: RelayPrincipal, request: Readonly<{
      conversationId: string; sequence: string; bodyHash: string
    }>): string {
      const key = authorizedScope(principal, request?.conversationId)
      const n = sequence("ack", request?.sequence, false)
      const hash = request?.bodyHash
      if (typeof hash !== "string" || !BODY_HASH.test(hash))
        return fail("ack", "invalid_argument", "ACK requires exact SHA-256 bodyHash")
      return transaction(() => {
        const state = clientState(key)
        const current = sequence("ack", state.ack)
        if (n === current) {
          if (state.ack_hash === hash) return current.toString()
          return fail("ack", "body_mismatch", "Duplicate ACK hash differs from applied event")
        }
        if (n !== current + 1n)
          return fail("ack", n > current + 1n ? "future_cursor" : "cursor_regression",
            "ACK must commit the next contiguous delivery")
        const row = db.prepare("SELECT body_hash FROM delivery WHERE scope_key=? AND seq=?")
          .get(key, seqKey(n)) as { body_hash: string } | undefined
        if (!row || row.body_hash !== hash)
          return fail("ack", "body_mismatch", "ACK is missing exact delivery proof")
        db.prepare("UPDATE client_state SET ack=?,ack_hash=? WHERE scope_key=?")
          .run(n.toString(), hash, key)
        return n.toString()
      })
    },
    close() {
      if (closed) return
      if (ongoing.size)
        return fail("close", "in_flight", "Cannot close relay with an active backend read")
      db.close()
      closed = true
    },
  }
}
