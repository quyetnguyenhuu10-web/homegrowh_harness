import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { DatabaseSync } from "node:sqlite"

/**
 * V0's exact normalized Chat Workspace Send input. Extra properties (images,
 * mentions, implicit model defaults, etc.) are deliberately unsupported.
 */
export type SendInput = Readonly<{
  type: "send"
  id: string
  conversationId: string
  text: string
  items: Readonly<{ model_id: string; access: string }>
}>

export type SendIdClaimInput = Readonly<{
  backendId: string
  userId: string
  clientId: string
  conversationId: string
  requestId: string
  sendId: string
  sendInput: SendInput
}>

export type SendIdClaim = Readonly<{
  backendId: string
  sendId: string
  userId: string
  clientId: string
  conversationId: string
  requestId: string
  /** sha256:hex of the complete, strictly normalized V0 Send input. */
  fingerprint: string
}>

export type SendIdClaimResult = SendIdClaim &
  Readonly<{ status: "claimed" | "existing" }>

export type SendIdLookup = Readonly<{ backendId: string; sendId: string }>

/** Trusted caller MUST first verify this proof in the actual Backend event journal. */
export type SendIdEvidenceInput =
  | Readonly<{
    backendId: string
    sendId: string
    conversationId: string
    sourceEpoch: string
    sourceSequence: string
    bodyHash: string
    kind: "activity"
    status: "running" | "completed" | "failed"
  }>
  | Readonly<{
    backendId: string
    sendId: string
    conversationId: string
    sourceEpoch: string
    sourceSequence: string
    bodyHash: string
    kind: "send_persisted"
    throughPosition: string
  }>

export type SendIdEvidence = SendIdEvidenceInput & Readonly<{ sourceId: string }>
export type SendIdEvidenceResult = SendIdEvidence &
  Readonly<{ statusOfRecord: "recorded" | "existing" }>

export type SendIdLedgerErrorCode =
  | "invalid_argument" | "invalid_send_input" | "body_mismatch"
  | "duplicate_identity" | "missing_claim" | "scope_mismatch"
  | "epoch_mismatch" | "cursor_regression" | "evidence_conflict"
  | "retention_full" | "closed" | "schema_mismatch" | "storage_unavailable"

export class SendIdLedgerFault extends Error {
  readonly source = "send_id_ledger"
  constructor(readonly operation: string, readonly type: SendIdLedgerErrorCode,
    message: string) {
    super(message)
    this.name = "SendIdLedgerFault"
  }
}

const MAX_SEND_TEXT_BYTES = 32 * 1024
const MAX_CANONICAL_BYTES = 40 * 1024
const MAX_CLAIMS = 200_000
const MAX_EVIDENCE = 400_000
const MAX_EVIDENCE_PER_SEND = 4096
const MAX_SEQUENCE = (1n << 64n) - 1n
const SEND_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SOURCE_EPOCH =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HASH = /^sha256:[a-f0-9]{64}$/
const FORMAT = "hh-send-id-ledger/v1"

type ClaimRow = {
  backend_id: string; send_id: string; user_id: string; client_id: string
  conversation_id: string; request_id: string
  fingerprint: string; input_json: string
}
type EvidenceRow = {
  backend_id: string; send_id: string; conversation_id: string
  source_epoch: string; source_seq: string; body_hash: string
  kind: "activity" | "send_persisted"
  activity_status: "running" | "completed" | "failed" | null
  through_position: string | null
}

function fault(operation: string, type: SendIdLedgerErrorCode, message: string): never {
  throw new SendIdLedgerFault(operation, type, message)
}
function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype
      || Object.getPrototypeOf(value) === null)
}
function exact(value: unknown, names: readonly string[],
  operation: string): Record<string, unknown> {
  if (!plainObject(value) || Object.keys(value).length !== names.length
    || names.some(name => !Object.hasOwn(value, name)))
    return fault(operation, "invalid_argument", "Unexpected or missing input field")
  return value
}
function validUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}
function control(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}
function identity(operation: string, raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 256
    || !validUtf16(raw) || control(raw) || Buffer.byteLength(raw, "utf8") > 1024)
    return fault(operation, "invalid_argument", label + " is not a bounded identifier")
  return raw
}
function modelSelection(raw: unknown, label: string): string {
  const value = identity("claim", raw, label)
  if (value.trim() !== value)
    return fault("claim", "invalid_send_input", label + " cannot have surrounding whitespace")
  return value
}
function sendId(operation: string, raw: unknown): string {
  const id = identity(operation, raw, "sendId")
  if (!SEND_ID.test(id))
    return fault(operation, "invalid_send_input", "Send ID violates the V0 idempotency format")
  return id
}
function canonicalInput(raw: unknown, send: string,
  conversation: string): { json: string; fingerprint: string } {
  const input = exact(raw, ["type", "id", "conversationId", "text", "items"], "claim")
  if (input.type !== "send" || input.id !== send || input.conversationId !== conversation)
    return fault("claim", "scope_mismatch", "Send input does not belong to this claim")
  if (typeof input.text !== "string" || input.text.trim().length === 0
    || input.text.includes("\0") || !validUtf16(input.text)
    || Buffer.byteLength(input.text, "utf8") > MAX_SEND_TEXT_BYTES)
    return fault("claim", "invalid_send_input", "Send text is empty, malformed or oversized")
  const items = exact(input.items, ["model_id", "access"], "claim")
  const modelId = modelSelection(items.model_id, "model_id")
  const access = modelSelection(items.access, "access")
  // All original scalar values are preserved. Explicit field order gives a
  // stable digest across JavaScript property insertion order; NO Unicode
  // normalization, trimming, implicit defaults or extra input projections.
  const json = JSON.stringify({
    type: "send", id: send, conversationId: conversation, text: input.text,
    items: { model_id: modelId, access },
  })
  if (Buffer.byteLength(json, "utf8") > MAX_CANONICAL_BYTES)
    return fault("claim", "invalid_send_input", "Canonical Send input exceeds storage limit")
  return { json, fingerprint: "sha256:"
    + createHash("sha256").update(json, "utf8").digest("hex") }
}
function validatedClaim(raw: unknown): ClaimRow {
  const value = exact(raw,
    ["backendId", "userId", "clientId", "conversationId",
      "requestId", "sendId", "sendInput"], "claim")
  const backend = identity("claim", value.backendId, "backendId")
  const user = identity("claim", value.userId, "userId")
  const client = identity("claim", value.clientId, "clientId")
  const conversation = identity("claim", value.conversationId, "conversationId")
  const request = identity("claim", value.requestId, "requestId")
  const id = sendId("claim", value.sendId)
  const normalized = canonicalInput(value.sendInput, id, conversation)
  return {
    backend_id: backend, send_id: id, user_id: user, client_id: client,
    conversation_id: conversation, request_id: request,
    fingerprint: normalized.fingerprint, input_json: normalized.json,
  }
}
function lookupKey(raw: unknown, operation: string): SendIdLookup {
  const value = exact(raw, ["backendId", "sendId"], operation)
  return { backendId: identity(operation, value.backendId, "backendId"),
    sendId: sendId(operation, value.sendId) }
}
function rowClaim(row: ClaimRow): SendIdClaim {
  return {
    backendId: row.backend_id, sendId: row.send_id,
    userId: row.user_id, clientId: row.client_id,
    conversationId: row.conversation_id, requestId: row.request_id,
    fingerprint: row.fingerprint,
  }
}
function uint64(operation: string, raw: unknown, allowZero: boolean): bigint {
  if (typeof raw !== "string" || raw.length > 20
    || !/^(0|[1-9][0-9]*)$/.test(raw))
    return fault(operation, "invalid_argument", "Source sequence must be canonical uint64 text")
  const n = BigInt(raw)
  if (n > MAX_SEQUENCE || (!allowZero && n === 0n))
    return fault(operation, "invalid_argument", "Source sequence is outside uint64 range")
  return n
}
function seqKey(sequence: bigint): string { return sequence.toString().padStart(20, "0") }
function validatedEvidence(raw: unknown): EvidenceRow {
  if (!plainObject(raw) || (raw.kind !== "activity" && raw.kind !== "send_persisted"))
    return fault("record_evidence", "invalid_argument", "Unknown backend evidence kind")
  exact(raw, raw.kind === "activity"
    ? ["backendId", "sendId", "conversationId", "sourceEpoch",
      "sourceSequence", "bodyHash", "kind", "status"]
    : ["backendId", "sendId", "conversationId", "sourceEpoch",
      "sourceSequence", "bodyHash", "kind", "throughPosition"], "record_evidence")
  const backend = identity("record_evidence", raw.backendId, "backendId")
  const id = sendId("record_evidence", raw.sendId)
  const conversation = identity("record_evidence", raw.conversationId, "conversationId")
  if (typeof raw.sourceEpoch !== "string" || !SOURCE_EPOCH.test(raw.sourceEpoch))
    return fault("record_evidence", "invalid_argument", "Backend source epoch is invalid")
  const n = uint64("record_evidence", raw.sourceSequence, false)
  if (typeof raw.bodyHash !== "string" || !HASH.test(raw.bodyHash))
    return fault("record_evidence", "invalid_argument", "Verified source hash must be sha256:hex")
  if (raw.kind === "activity"
    && raw.status !== "running" && raw.status !== "completed" && raw.status !== "failed")
    return fault("record_evidence", "invalid_argument", "Activity proof has no observed status")
  if (raw.kind === "send_persisted")
    uint64("record_evidence", raw.throughPosition, false)
  return {
    backend_id: backend, send_id: id, conversation_id: conversation,
    source_epoch: raw.sourceEpoch, source_seq: seqKey(n),
    body_hash: raw.bodyHash, kind: raw.kind,
    activity_status: raw.kind === "activity" ? raw.status as EvidenceRow["activity_status"] : null,
    through_position: raw.kind === "send_persisted" ? raw.throughPosition as string : null,
  }
}
function rowEvidence(row: EvidenceRow): SendIdEvidence {
  const common = {
    backendId: row.backend_id, sendId: row.send_id, conversationId: row.conversation_id,
    sourceEpoch: row.source_epoch, sourceSequence: BigInt(row.source_seq).toString(),
    sourceId: row.source_epoch + "." + BigInt(row.source_seq).toString(),
    bodyHash: row.body_hash,
  }
  return row.kind === "activity"
    ? { ...common, kind: "activity", status: row.activity_status! }
    : { ...common, kind: "send_persisted", throughPosition: row.through_position! }
}

function sqliteBusy(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false
  const obj = cause as { errcode?: unknown; code?: unknown; message?: unknown }
  if (typeof obj.errcode === "number" && (obj.errcode & 0xff) === 5) return true
  if (typeof obj.errcode === "number" && (obj.errcode & 0xff) === 6) return true
  return typeof obj.message === "string"
    && /(?:database|schema) is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)/i.test(obj.message)
}

/**
 * A brand-new SQLite file can be concurrently changed to WAL by another
 * process. In that narrow PRAGMA phase SQLite can return SQLITE_BUSY without
 * honoring busy_timeout. Retry only local WAL initialization (NEVER a Send
 * command or its claim after a known commit), and fail closed at the bound.
 */
function establishWal(db: DatabaseSync): void {
  const waitCell = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }
      if (mode.journal_mode.toLowerCase() === "wal") return
      const switched = db.prepare("PRAGMA journal_mode=WAL").get() as {
        journal_mode: string
      }
      if (switched.journal_mode.toLowerCase() === "wal") return
      fault("open", "storage_unavailable", "SQLite refused required WAL mode")
    } catch (cause) {
      if (!sqliteBusy(cause) || attempt === 119) throw cause
      Atomics.wait(waitCell, 0, 0, 25)
    }
  }
}

/**
 * Open a local durable Send-ID claim fence. There is intentionally NO release,
 * retry, dispatch, Send execution or Session finalization method.
 *
 * Call claim() BEFORE attempting the Gateway Send journal admission. If this
 * claim commits but admission fails or the process dies, it remains an orphan
 * that requires explicit reconciliation: NEVER automatically roll it back.
 */
export function openSendIdLedger(file: string) {
  if (typeof file !== "string" || !isAbsolute(file) || file.includes("\0")
    || file.length > 4096)
    return fault("open", "invalid_argument", "Trusted Send ledger requires an absolute DB path")
  mkdirSync(dirname(file), { recursive: true })
  let db: DatabaseSync
  try { db = new DatabaseSync(file, { timeout: 15_000 }) }
  catch { return fault("open", "storage_unavailable", "Cannot open Send-ID SQLite database") }
  let closed = false
  let initializing = "busy_timeout"
  try {
    // Set busy_timeout BEFORE the journal-mode change. Multiple independent
    // processes can race while the database does not exist yet; the first
    // schema initializer must own an IMMEDIATE transaction and the rest wait.
    db.exec("PRAGMA busy_timeout=15000;")
    initializing = "wal_mode"
    establishWal(db)
    db.exec("PRAGMA synchronous=FULL;"
      + " PRAGMA foreign_keys=ON; PRAGMA max_page_count=262144;")
    initializing = "schema_lock"
    db.exec("BEGIN IMMEDIATE")
    initializing = "schema"
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
    if (version !== 0 && version !== 1)
      fault("open", "schema_mismatch", "Unsupported Send ledger schema version")
    db.exec([
      "CREATE TABLE IF NOT EXISTS ledger_meta(name TEXT PRIMARY KEY,value TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS ledger_counts(name TEXT PRIMARY KEY,value INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS send_claims("
        + "backend_id TEXT NOT NULL,send_id TEXT NOT NULL,"
        + "user_id TEXT NOT NULL,client_id TEXT NOT NULL,conversation_id TEXT NOT NULL,"
        + "request_id TEXT NOT NULL,fingerprint TEXT NOT NULL,input_json TEXT NOT NULL,"
        + "PRIMARY KEY(backend_id,send_id),"
        + "UNIQUE(backend_id,user_id,client_id,conversation_id,request_id))",
      "CREATE TABLE IF NOT EXISTS backend_evidence_epoch("
        + "backend_id TEXT PRIMARY KEY,source_epoch TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS send_evidence("
        + "backend_id TEXT NOT NULL,send_id TEXT NOT NULL,conversation_id TEXT NOT NULL,"
        + "source_epoch TEXT NOT NULL,source_seq TEXT NOT NULL,body_hash TEXT NOT NULL,"
        + "kind TEXT NOT NULL CHECK(kind IN ('activity','send_persisted')),"
        + "activity_status TEXT,through_position TEXT,"
        + "PRIMARY KEY(backend_id,send_id,source_epoch,source_seq),"
        + "UNIQUE(backend_id,source_epoch,source_seq),"
        + "FOREIGN KEY(backend_id,send_id) REFERENCES send_claims(backend_id,send_id))",
      "CREATE INDEX IF NOT EXISTS evidence_order ON send_evidence(backend_id,send_id,source_seq)",
      "PRAGMA user_version=1",
    ].join(";") + ";")
    db.prepare("INSERT OR IGNORE INTO ledger_meta(name,value) VALUES ('format',?)").run(FORMAT)
    const format = db.prepare("SELECT value FROM ledger_meta WHERE name='format'")
      .get() as { value: string } | undefined
    if (format?.value !== FORMAT)
      fault("open", "schema_mismatch", "Another format owns this Send-ID SQLite file")
    for (const name of ["claims", "evidence"])
      db.prepare("INSERT OR IGNORE INTO ledger_counts(name,value) VALUES (?,0)").run(name)
    initializing = "commit"
    db.exec("COMMIT")
  } catch (cause) {
    if (db.isTransaction) {
      try { db.exec("ROLLBACK") } catch { /* Safe cleanup after failed SQLite initialization. */ }
    }
    db.close()
    if (cause instanceof SendIdLedgerFault) throw cause
    return fault("open", "storage_unavailable",
      "Could not initialize Send-ID SQLite schema at " + initializing)
  }
  function live(operation: string) {
    if (closed) fault(operation, "closed", "Send-ID ledger is closed")
  }
  function transaction<T>(operation: string, run: () => T): T {
    live(operation)
    try { db.exec("BEGIN IMMEDIATE") }
    catch { return fault(operation, "storage_unavailable", "Cannot lock Send-ID SQLite database") }
    try {
      const result = run()
      db.exec("COMMIT")
      return result
    } catch (cause) {
      try { db.exec("ROLLBACK") } catch { /* Keep the original exception class. */ }
      if (cause instanceof SendIdLedgerFault) throw cause
      return fault(operation, "storage_unavailable", "Send-ID SQLite commit did not complete")
    }
  }
  function selectClaim(backend: string, id: string): ClaimRow | null {
    return (db.prepare("SELECT * FROM send_claims WHERE backend_id=? AND send_id=?")
      .get(backend, id) as ClaimRow | undefined) ?? null
  }
  function count(name: "claims" | "evidence"): number {
    return (db.prepare("SELECT value FROM ledger_counts WHERE name=?")
      .get(name) as { value: number }).value
  }
  function read<T>(operation: string, run: () => T): T {
    live(operation)
    try { return run() }
    catch (cause) {
      if (cause instanceof SendIdLedgerFault) throw cause
      return fault(operation, "storage_unavailable", "Send-ID SQLite read failed")
    }
  }
  return {
    claim(input: SendIdClaimInput): SendIdClaimResult {
      const candidate = validatedClaim(input)
      return transaction("claim", () => {
        const old = selectClaim(candidate.backend_id, candidate.send_id)
        if (old) {
          if (old.user_id !== candidate.user_id
            || old.client_id !== candidate.client_id
            || old.conversation_id !== candidate.conversation_id
            || old.request_id !== candidate.request_id)
            return fault("claim", "duplicate_identity",
              "Send ID is permanently owned by a different request or principal")
          if (old.fingerprint !== candidate.fingerprint || old.input_json !== candidate.input_json)
            return fault("claim", "body_mismatch", "Send ID input differs from committed claim")
          return { status: "existing" as const, ...rowClaim(old) }
        }
        const alias = db.prepare("SELECT send_id FROM send_claims WHERE "
          + "backend_id=? AND user_id=? AND client_id=? AND conversation_id=? AND request_id=?")
          .get(candidate.backend_id, candidate.user_id, candidate.client_id,
            candidate.conversation_id, candidate.request_id) as { send_id: string } | undefined
        if (alias)
          return fault("claim", "duplicate_identity",
            "Outer request ID already owns a different Send ID")
        if (count("claims") >= MAX_CLAIMS)
          return fault("claim", "retention_full",
            "Irreversible Send-ID reservation capacity reached")
        db.prepare("INSERT INTO send_claims(backend_id,send_id,user_id,client_id,"
          + "conversation_id,request_id,fingerprint,input_json) VALUES (?,?,?,?,?,?,?,?)")
          .run(candidate.backend_id, candidate.send_id, candidate.user_id, candidate.client_id,
            candidate.conversation_id, candidate.request_id,
            candidate.fingerprint, candidate.input_json)
        db.prepare("UPDATE ledger_counts SET value=value+1 WHERE name='claims'").run()
        return { status: "claimed" as const, ...rowClaim(candidate) }
      })
    },
    lookup(input: SendIdLookup): SendIdClaim | null {
      const { backendId, sendId: id } = lookupKey(input, "lookup")
      return read("lookup", () => {
        const row = selectClaim(backendId, id)
        return row ? rowClaim(row) : null
      })
    },
    /**
     * Trusted server-side source proof only, NOT an HTTP ACK. The caller must
     * independently verify backend event id/epoch/hash and exact Send
     * conversation/status in the canonical Backend event journal.
     */
    recordEvidence(input: SendIdEvidenceInput): SendIdEvidenceResult {
      const candidate = validatedEvidence(input)
      return transaction("record_evidence", () => {
        const claim = selectClaim(candidate.backend_id, candidate.send_id)
        if (!claim) return fault("record_evidence", "missing_claim",
          "Cannot attach a backend event to an unknown Send ID")
        if (claim.conversation_id !== candidate.conversation_id)
          return fault("record_evidence", "scope_mismatch",
            "Backend event refers to a different conversation")
        const backendEpoch = db.prepare(
          "SELECT source_epoch FROM backend_evidence_epoch WHERE backend_id=?")
          .get(candidate.backend_id) as { source_epoch: string } | undefined
        if (backendEpoch && backendEpoch.source_epoch !== candidate.source_epoch)
          return fault("record_evidence", "epoch_mismatch",
            "Backend source epoch changed; explicit recovery required")
        const existing = db.prepare("SELECT * FROM send_evidence"
          + " WHERE backend_id=? AND send_id=? AND source_epoch=? AND source_seq=?")
          .get(candidate.backend_id, candidate.send_id,
            candidate.source_epoch, candidate.source_seq) as EvidenceRow | undefined
        if (existing) {
          if (existing.conversation_id !== candidate.conversation_id
            || existing.body_hash !== candidate.body_hash || existing.kind !== candidate.kind
            || existing.activity_status !== candidate.activity_status
            || existing.through_position !== candidate.through_position)
            return fault("record_evidence", "evidence_conflict",
              "Existing source sequence has different verified proof")
          return { statusOfRecord: "existing" as const, ...rowEvidence(existing) }
        }
        const sourceAlias = db.prepare(
          "SELECT send_id FROM send_evidence"
          + " WHERE backend_id=? AND source_epoch=? AND source_seq=?")
          .get(candidate.backend_id, candidate.source_epoch,
            candidate.source_seq) as { send_id: string } | undefined
        if (sourceAlias)
          return fault("record_evidence", "evidence_conflict",
            "One backend event sequence cannot prove a different Send")
        const latest = db.prepare("SELECT * FROM send_evidence"
          + " WHERE backend_id=? AND send_id=? ORDER BY source_seq DESC LIMIT 1")
          .get(candidate.backend_id, candidate.send_id) as EvidenceRow | undefined
        if (latest && candidate.source_seq <= latest.source_seq)
          return fault("record_evidence", "cursor_regression",
            "Backend evidence must advance monotonically")
        const final = db.prepare("SELECT activity_status FROM send_evidence"
          + " WHERE backend_id=? AND send_id=? AND kind='activity'"
          + " AND activity_status IN ('completed','failed')"
          + " ORDER BY source_seq DESC LIMIT 1")
          .get(candidate.backend_id, candidate.send_id) as
          { activity_status: "completed" | "failed" } | undefined
        if (final && candidate.kind === "activity"
          && candidate.activity_status !== final.activity_status)
          return fault("record_evidence", "evidence_conflict",
            "Observed terminal activity cannot regress or change status")
        const perSend = (db.prepare("SELECT COUNT(*) AS n FROM send_evidence"
          + " WHERE backend_id=? AND send_id=?")
          .get(candidate.backend_id, candidate.send_id) as { n: number }).n
        if (count("evidence") >= MAX_EVIDENCE || perSend >= MAX_EVIDENCE_PER_SEND)
          return fault("record_evidence", "retention_full",
            "Irreversible source proof storage limit reached")
        if (!backendEpoch)
          db.prepare("INSERT INTO backend_evidence_epoch(backend_id,source_epoch)"
            + " VALUES (?,?)").run(candidate.backend_id, candidate.source_epoch)
        db.prepare("INSERT INTO send_evidence(backend_id,send_id,conversation_id,"
          + "source_epoch,source_seq,body_hash,kind,activity_status,through_position)"
          + " VALUES (?,?,?,?,?,?,?,?,?)").run(
          candidate.backend_id, candidate.send_id, candidate.conversation_id,
          candidate.source_epoch, candidate.source_seq, candidate.body_hash,
          candidate.kind, candidate.activity_status, candidate.through_position)
        db.prepare("UPDATE ledger_counts SET value=value+1 WHERE name='evidence'").run()
        return { statusOfRecord: "recorded" as const, ...rowEvidence(candidate) }
      })
    },
    lookupEvidence(input: SendIdLookup): readonly SendIdEvidence[] {
      const { backendId, sendId: id } = lookupKey(input, "lookup_evidence")
      return read("lookup_evidence", () => {
        const rows = db.prepare("SELECT * FROM send_evidence"
          + " WHERE backend_id=? AND send_id=? ORDER BY source_seq ASC")
          .all(backendId, id) as EvidenceRow[]
        return rows.map(rowEvidence)
      })
    },
    close(): void {
      if (closed) return
      db.close()
      closed = true
    },
  }
}
