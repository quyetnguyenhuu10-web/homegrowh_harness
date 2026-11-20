import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"

/**
 * Node 24 SQLite journal for ONE physical transport authority.
 *
 * Independent of @hh/sequence-replay: compose canonicalJson() with bodyJson
 * at the caller. Stores exact JSON bytes + SHA-256 in SQLite before sending.
 * Never performs business operations, network retry or process recovery.
 */
export type JournalDirection =
  | "app_to_gateway" | "gateway_to_backend" | "backend_to_gateway" | "gateway_to_app"

export type JournalScope = Readonly<{
  direction: JournalDirection
  streamId: string
  streamEpoch: string
}>

export type JournalEnvelope = JournalScope & Readonly<{
  sequence: string
  messageId: string
  bodyJson: string
  bodyHash: string
}>

export type IncomingOutcome = "applied" | "rejected"
export type IncomingState = "staged" | "processing" | IncomingOutcome
export type IncomingReceipt = JournalEnvelope & Readonly<{
  state: IncomingState
  resultJson: string | null
}>

export type JournalCode = "invalid_argument" | "invalid_json" | "invalid_sequence"
  | "sequence_exhausted" | "epoch_mismatch" | "body_mismatch"
  | "duplicate_identity" | "future_cursor" | "cursor_regression"
  | "gap_too_large" | "buffer_full" | "unresolved"
  | "invalid_state" | "receipt_unavailable" | "closed" | "schema_mismatch"

export class JournalFault extends Error {
  readonly source = "sequence_journal"
  readonly type: JournalCode
  constructor(readonly operation: string, type: JournalCode, message: string) {
    super(message)
    this.name = "JournalFault"
    this.type = type
  }
}

const MAX = (1n << 64n) - 1n
const MAX_JSON_BYTES = 1024 * 1024
const DIRECTIONS: readonly string[] =
  ["app_to_gateway", "gateway_to_backend", "backend_to_gateway", "gateway_to_app"]

function fault(operation: string, type: JournalCode, message: string): never {
  throw new JournalFault(operation, type, message)
}
function id(operation: string, value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 256 || value.includes("\0"))
    return fault(operation, "invalid_argument", label + " must be a nonempty bounded string")
  return value
}
function parseSequence(operation: string, value: unknown, allowZero = true): bigint {
  if (typeof value !== "string" || value.length > 20 || !/^(0|[1-9][0-9]*)$/.test(value))
    return fault(operation, "invalid_sequence", "Sequence must be canonical decimal uint64 text")
  const parsed = BigInt(value)
  if (parsed > MAX || (!allowZero && parsed === 0n))
    return fault(operation, "invalid_sequence", "Sequence outside uint64 range")
  return parsed
}
function bound(operation: string, value: number | undefined, defaultValue: number): number {
  const limit = value ?? defaultValue
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000_000)
    return fault(operation, "invalid_argument", "Limit must be an integer 1..1000000")
  return limit
}
function content(operation: string, body: unknown): { bodyJson: string; bodyHash: string } {
  if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MAX_JSON_BYTES)
    return fault(operation, "invalid_json", "JSON body must be a string up to 1 MiB")
  try { JSON.parse(body) }
  catch { return fault(operation, "invalid_json", "Invalid JSON body") }
  return { bodyJson: body, bodyHash: "sha256:" + createHash("sha256").update(body, "utf8").digest("hex") }
}
function validatedScope(operation: string, value: JournalScope): { key: string; base: string } {
  if (!value || typeof value !== "object" || !DIRECTIONS.includes(value.direction))
    return fault(operation, "invalid_argument", "Unknown transport direction")
  const streamId = id(operation, value.streamId, "streamId")
  const epoch = id(operation, value.streamEpoch, "streamEpoch")
  return { key: JSON.stringify([value.direction, streamId, epoch]),
    base: JSON.stringify([value.direction, streamId]) }
}
function keyOf(n: bigint): string { return n.toString().padStart(20, "0") }

type Row = Record<string, unknown>
type OutgoingRow = Row & { seq: string; message_id: string; body_json: string; body_hash: string }
type IncomingRow = OutgoingRow & { state: IncomingState; result_json: string | null }

function out(scope: JournalScope, row: OutgoingRow): JournalEnvelope {
  return { ...scope, sequence: BigInt(row.seq).toString(),
    messageId: row.message_id, bodyJson: row.body_json, bodyHash: row.body_hash }
}
function incoming(scope: JournalScope, row: IncomingRow): IncomingReceipt {
  return { ...out(scope, row), state: row.state, resultJson: row.result_json }
}
function matching(row: OutgoingRow, candidate: { messageId: string; bodyJson: string; bodyHash: string }) {
  return row.message_id === candidate.messageId
    && row.body_json === candidate.bodyJson && row.body_hash === candidate.bodyHash
}

export function openSequenceJournal(file: string, settings: {
  maxAhead?: number
  maxStaged?: number
} = {}) {
  if (typeof file !== "string" || file.length === 0 || file.includes("\0")
    || file === ":memory:" || file.startsWith("file::memory:"))
    fault("open", "invalid_argument", "SQLite file path must come from trusted configuration")
  const maxAhead = bound("open", settings.maxAhead, 4096)
  const maxStaged = bound("open", settings.maxStaged, 1024)
  mkdirSync(dirname(file), { recursive: true })
  const database = new DatabaseSync(file, { timeout: 5000 })
  let closed = false
  try {
    database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;")
    const version = Number((database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)
    if (version !== 0 && version !== 1)
      fault("open", "schema_mismatch", "Unsupported sequence journal schema")
    const schema = [
      "CREATE TABLE IF NOT EXISTS stream_epoch (base_key TEXT PRIMARY KEY, epoch TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS scope_state ("
        + "lane_key TEXT PRIMARY KEY, head TEXT NOT NULL DEFAULT '0', cursor TEXT NOT NULL DEFAULT '0')",
      "CREATE TABLE IF NOT EXISTS outgoing ("
        + "lane_key TEXT NOT NULL, seq TEXT NOT NULL, message_id TEXT NOT NULL,"
        + "body_json TEXT NOT NULL, body_hash TEXT NOT NULL,"
        + "PRIMARY KEY(lane_key, seq), UNIQUE(lane_key, message_id))",
      "CREATE TABLE IF NOT EXISTS outgoing_ack ("
        + "lane_key TEXT NOT NULL, receiver_id TEXT NOT NULL, cursor TEXT NOT NULL,"
        + "PRIMARY KEY(lane_key, receiver_id))",
      "CREATE TABLE IF NOT EXISTS incoming ("
        + "lane_key TEXT NOT NULL, seq TEXT NOT NULL, message_id TEXT NOT NULL,"
        + "body_json TEXT NOT NULL, body_hash TEXT NOT NULL,"
        + "state TEXT NOT NULL CHECK(state IN ('staged','processing','applied','rejected')),"
        + "result_json TEXT, PRIMARY KEY(lane_key, seq), UNIQUE(lane_key, message_id))",
      "PRAGMA user_version=1",
    ]
    database.exec(schema.join(";") + ";")
  } catch (cause) {
    database.close()
    throw cause
  }

  function live(operation: string) {
    if (closed) fault(operation, "closed", "Sequence journal is closed")
  }
  function tx<T>(operation: string, run: () => T): T {
    live(operation)
    database.exec("BEGIN IMMEDIATE")
    try {
      const result = run()
      database.exec("COMMIT")
      return result
    } catch (cause) {
      database.exec("ROLLBACK")
      throw cause
    }
  }
  function register(operation: string, scope: JournalScope): string {
    const { key, base } = validatedScope(operation, scope)
    const existing = database.prepare("SELECT epoch FROM stream_epoch WHERE base_key=?")
      .get(base) as { epoch: string } | undefined
    if (existing && existing.epoch !== scope.streamEpoch)
      return fault(operation, "epoch_mismatch", "Stream epoch must be explicitly reconciled")
    if (!existing) database.prepare("INSERT INTO stream_epoch(base_key,epoch) VALUES (?,?)")
      .run(base, scope.streamEpoch)
    database.prepare("INSERT OR IGNORE INTO scope_state(lane_key) VALUES (?)").run(key)
    return key
  }
  function scopeRead(operation: string, scope: JournalScope): string {
    const { key, base } = validatedScope(operation, scope)
    live(operation)
    const epoch = database.prepare("SELECT epoch FROM stream_epoch WHERE base_key=?")
      .get(base) as { epoch: string } | undefined
    if (epoch && epoch.epoch !== scope.streamEpoch)
      return fault(operation, "epoch_mismatch", "Stream epoch does not match owner")
    return key
  }
  function state(key: string): { head: string; cursor: string } {
    return (database.prepare("SELECT head,cursor FROM scope_state WHERE lane_key=?")
      .get(key) as { head: string; cursor: string } | undefined) ?? { head: "0", cursor: "0" }
  }
  function inboundSequence(key: string, n: string): IncomingRow | undefined {
    return database.prepare("SELECT seq,message_id,body_json,body_hash,state,result_json FROM incoming WHERE lane_key=? AND seq=?")
      .get(key, keyOf(BigInt(n))) as IncomingRow | undefined
  }

  return {
    appendOutgoing(scope: JournalScope, messageId: string, bodyJson: string): JournalEnvelope {
      const operation = "append_outgoing"
      id(operation, messageId, "messageId")
      const body = content(operation, bodyJson)
      return tx(operation, () => {
        const key = register(operation, scope)
        const existing = database.prepare(
          "SELECT seq,message_id,body_json,body_hash FROM outgoing WHERE lane_key=? AND message_id=?"
        ).get(key, messageId) as OutgoingRow | undefined
        if (existing) {
          if (!matching(existing, { messageId, ...body }))
            return fault(operation, "body_mismatch", "Duplicate message ID has different body")
          return out(scope, existing)
        }
        const previous = parseSequence(operation, state(key).head)
        if (previous >= MAX) return fault(operation, "sequence_exhausted", "Epoch sequence exhausted")
        const next = previous + 1n
        database.prepare(
          "INSERT INTO outgoing(lane_key,seq,message_id,body_json,body_hash) VALUES (?,?,?,?,?)"
        ).run(key, keyOf(next), messageId, body.bodyJson, body.bodyHash)
        database.prepare("UPDATE scope_state SET head=? WHERE lane_key=?")
          .run(next.toString(), key)
        return { ...scope, sequence: next.toString(), messageId, ...body }
      })
    },
    outgoingHead(scope: JournalScope): string {
      return state(scopeRead("outgoing_head", scope)).head
    },
    outgoingReceipt(scope: JournalScope, messageId: string): JournalEnvelope | null {
      id("outgoing_receipt", messageId, "messageId")
      const key = scopeRead("outgoing_receipt", scope)
      const row = database.prepare(
        "SELECT seq,message_id,body_json,body_hash FROM outgoing WHERE lane_key=? AND message_id=?"
      ).get(key, messageId) as OutgoingRow | undefined
      return row ? out(scope, row) : null
    },
    replayOutgoing(scope: JournalScope, afterSequence: string, limit = 64) {
      const operation = "replay_outgoing"
      const key = scopeRead(operation, scope)
      const after = parseSequence(operation, afterSequence)
      const max = bound(operation, limit, 64)
      const head = parseSequence(operation, state(key).head)
      if (after > head) return fault(operation, "future_cursor", "Replay cursor exceeds sender head")
      const rows = database.prepare(
        "SELECT seq,message_id,body_json,body_hash FROM outgoing WHERE lane_key=? AND seq>? ORDER BY seq ASC LIMIT ?"
      ).all(key, keyOf(after), max) as OutgoingRow[]
      const last = rows.length > 0 ? BigInt(rows[rows.length - 1]!.seq) : after
      return { events: rows.map(row => out(scope, row)),
        headSequence: head.toString(), nextSequence: (last + 1n).toString(),
        hasMore: last < head }
    },
    ackOutgoing(scope: JournalScope, receiverId: string, lastAppliedSequence: string): string {
      const operation = "ack_outgoing"
      id(operation, receiverId, "receiverId")
      const cursor = parseSequence(operation, lastAppliedSequence)
      return tx(operation, () => {
        const key = register(operation, scope)
        if (cursor > parseSequence(operation, state(key).head))
          return fault(operation, "future_cursor", "ACK is ahead of the sender head")
        const prior = database.prepare(
          "SELECT cursor FROM outgoing_ack WHERE lane_key=? AND receiver_id=?"
        ).get(key, receiverId) as { cursor: string } | undefined
        if (prior && cursor < parseSequence(operation, prior.cursor))
          return fault(operation, "cursor_regression", "Receiver cursor regressed")
        database.prepare(
          "INSERT INTO outgoing_ack(lane_key,receiver_id,cursor) VALUES (?,?,?) "
          + "ON CONFLICT(lane_key,receiver_id) DO UPDATE SET cursor=excluded.cursor"
        ).run(key, receiverId, cursor.toString())
        return cursor.toString()
      })
    },
    outgoingAck(scope: JournalScope, receiverId: string): string {
      id("outgoing_ack", receiverId, "receiverId")
      const key = scopeRead("outgoing_ack", scope)
      const row = database.prepare(
        "SELECT cursor FROM outgoing_ack WHERE lane_key=? AND receiver_id=?"
      ).get(key, receiverId) as { cursor: string } | undefined
      return row?.cursor ?? "0"
    },
    stageIncoming(scope: JournalScope, envelope: {
      sequence: string; messageId: string; bodyJson: string; bodyHash: string
    }) {
      const operation = "stage_incoming"
      const n = parseSequence(operation, envelope?.sequence, false)
      const messageId = id(operation, envelope?.messageId, "messageId")
      const body = content(operation, envelope?.bodyJson)
      if (envelope.bodyHash !== body.bodyHash)
        return fault(operation, "body_mismatch", "Incoming SHA-256 does not match JSON body")
      return tx(operation, () => {
        const key = register(operation, scope)
        const previous = inboundSequence(key, n.toString())
        if (previous) {
          if (!matching(previous, { messageId, ...body }))
            return fault(operation, "body_mismatch", "Sequence previously had different content")
          return { status: "duplicate" as const, state: previous.state,
            lastAppliedSequence: state(key).cursor }
        }
        const alias = database.prepare(
          "SELECT seq FROM incoming WHERE lane_key=? AND message_id=?"
        ).get(key, messageId) as { seq: string } | undefined
        if (alias) return fault(operation, "duplicate_identity", "Message ID belongs to another sequence")
        const cursor = parseSequence(operation, state(key).cursor)
        if (n <= cursor)
          return fault(operation, "receipt_unavailable", "Previously applied sequence lacks receipt")
        if (n - cursor > BigInt(maxAhead))
          return fault(operation, "gap_too_large", "Incoming sequence exceeds lookahead")
        const count = Number((database.prepare(
          "SELECT COUNT(*) AS count FROM incoming WHERE lane_key=? AND state='staged'"
        ).get(key) as { count: number }).count)
        if (count >= maxStaged && n !== cursor + 1n)
          return fault(operation, "buffer_full", "Pending incoming journal is full")
        database.prepare(
          "INSERT INTO incoming(lane_key,seq,message_id,body_json,body_hash,state) "
          + "VALUES (?,?,?,?,?,'staged')"
        ).run(key, keyOf(n), messageId, body.bodyJson, body.bodyHash)
        return { status: n === cursor + 1n ? "ready" as const : "gap" as const,
          state: "staged" as const, lastAppliedSequence: cursor.toString() }
      })
    },
    claimNextIncoming(scope: JournalScope) {
      const operation = "claim_next_incoming"
      return tx(operation, () => {
        const key = register(operation, scope)
        const cursor = parseSequence(operation, state(key).cursor)
        const row = inboundSequence(key, (cursor + 1n).toString())
        if (!row) return null
        if (row.state === "processing")
          return { status: "unresolved" as const, receipt: incoming(scope, row) }
        if (row.state !== "staged")
          return fault(operation, "invalid_state", "Unexpected state at incoming cursor head")
        database.prepare(
          "UPDATE incoming SET state='processing' WHERE lane_key=? AND seq=?"
        ).run(key, row.seq)
        return { status: "claimed" as const,
          receipt: { ...incoming(scope, row), state: "processing" as const } }
      })
    },
    settleIncoming(scope: JournalScope, nString: string, outcome: IncomingOutcome,
      resultJson: string) {
      const operation = "settle_incoming"
      const n = parseSequence(operation, nString, false)
      if (outcome !== "applied" && outcome !== "rejected")
        return fault(operation, "invalid_argument", "Outcome must be applied or rejected")
      const result = content(operation, resultJson)
      return tx(operation, () => {
        const key = register(operation, scope)
        const row = inboundSequence(key, n.toString())
        if (!row) return fault(operation, "receipt_unavailable", "Incoming message not in journal")
        const cursor = parseSequence(operation, state(key).cursor)
        if (n <= cursor) {
          if (row.state !== outcome || row.result_json !== result.bodyJson)
            return fault(operation, "body_mismatch", "Settlement conflicts with prior receipt")
          return incoming(scope, row)
        }
        if (n !== cursor + 1n || row.state !== "processing")
          return fault(operation, "invalid_state", "Incoming must be claimed and settled in order")
        database.prepare(
          "UPDATE incoming SET state=?,result_json=? WHERE lane_key=? AND seq=?"
        ).run(outcome, result.bodyJson, key, keyOf(n))
        database.prepare("UPDATE scope_state SET cursor=? WHERE lane_key=?")
          .run(n.toString(), key)
        return { ...incoming(scope, row), state: outcome, resultJson: result.bodyJson }
      })
    },
    incomingReceipt(scope: JournalScope, messageId: string): IncomingReceipt | null {
      id("incoming_receipt", messageId, "messageId")
      const key = scopeRead("incoming_receipt", scope)
      const row = database.prepare(
        "SELECT seq,message_id,body_json,body_hash,state,result_json FROM incoming "
          + "WHERE lane_key=? AND message_id=?"
      ).get(key, messageId) as IncomingRow | undefined
      return row ? incoming(scope, row) : null
    },
    incomingCursor(scope: JournalScope): string {
      return state(scopeRead("incoming_cursor", scope)).cursor
    },
    close(): void {
      if (closed) return
      closed = true
      database.close()
    },
  }
}
