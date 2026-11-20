import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { DatabaseSync } from "node:sqlite"

/** The exact native queue_draft payload; text is preserved byte-for-byte in the digest. */
export type DraftInput = Readonly<{
  id: string
  conversationId: string
  text: string
}>

export type DraftIdClaimInput = Readonly<{
  backendId: string
  userId: string
  clientId: string
  conversationId: string
  requestId: string
  draftId: string
  draftInput: DraftInput
}>

export type DraftIdLookup = Readonly<{
  backendId: string
  conversationId: string
  draftId: string
}>

export type DraftIdClaim = Readonly<{
  backendId: string
  conversationId: string
  draftId: string
  userId: string
  clientId: string
  requestId: string
  /** sha256:hex of JSON.stringify({id,conversationId,text}), in this field order. */
  fingerprint: string
}>

export type DraftIdClaimResult = DraftIdClaim &
  Readonly<{ status: "claimed" | "existing" }>

/** Exact outer confirmation command identity; never a Native inclusion proof. */
export type DraftIdConfirmationInput = Readonly<{
  backendId: string
  conversationId: string
  draftId: string
  userId: string
  clientId: string
  requestId: string
}>

export type DraftIdConfirmation = DraftIdConfirmationInput

export type DraftIdConfirmationResult = DraftIdConfirmation &
  Readonly<{ status: "claimed" | "existing" }>

export type DraftIdLedgerErrorCode =
  | "invalid_argument" | "invalid_draft_input" | "scope_mismatch"
  | "duplicate_identity" | "body_mismatch" | "missing_claim" | "retention_full"
  | "closed" | "schema_mismatch" | "storage_unavailable"

/** Compatible with the repository's six-field error envelope. */
export class DraftIdLedgerFault extends Error {
  readonly source = "draft_id_ledger"
  readonly data: readonly unknown[] = []
  readonly causes: readonly unknown[]

  constructor(readonly operation: string, readonly type: DraftIdLedgerErrorCode,
    message: string, underlying?: unknown) {
    super(message, underlying === undefined ? undefined : { cause: underlying })
    this.name = "DraftIdLedgerFault"
    this.causes = underlying === undefined ? [] : [underlying]
  }
}

/** Bounds storage while retaining irreversible claims; never evict a committed ID. */
const MAX_CLAIMS = 200_000
const MAX_CONFIRMATIONS = MAX_CLAIMS
const MAX_DRAFT_ID_BYTES = 256
const MAX_OTHER_ID_BYTES = 1024
const MAX_TEXT_BYTES = 65_536
const FORMAT_V1 = "hh-draft-id-ledger/v1"
const FORMAT_V2 = "hh-draft-id-ledger/v2"

type ClaimRow = {
  backend_id: string
  conversation_id: string
  draft_id: string
  user_id: string
  client_id: string
  request_id: string
  fingerprint: string
}

type ConfirmationRow = {
  backend_id: string
  conversation_id: string
  draft_id: string
  user_id: string
  client_id: string
  request_id: string
}

function fault(operation: string, type: DraftIdLedgerErrorCode,
  message: string, underlying?: unknown): never {
  throw new DraftIdLedgerFault(operation, type, message, underlying)
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype
      || Object.getPrototypeOf(value) === null)
}

function exact(value: unknown, fields: readonly string[],
  operation: string): Record<string, unknown> {
  if (!plainObject(value) || Reflect.ownKeys(value).length !== fields.length
    || fields.some(field => !Object.hasOwn(value, field)
      || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, field) ?? {}, "value")))
    return fault(operation, "invalid_argument", "Missing or unexpected field")
  return value
}

function validUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function identifier(operation: string, raw: unknown, name: string,
  maxBytes: number): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")
    || !validUtf16(raw) || Buffer.byteLength(raw, "utf8") > maxBytes)
    return fault(operation, "invalid_argument", name + " is malformed or exceeds its byte limit")
  return raw
}

/** No Unicode normalization, trimming or replacement of invalid UTF-16. */
function canonicalDraft(raw: unknown, draftId: string, conversationId: string): string {
  const input = exact(raw, ["id", "conversationId", "text"], "claim")
  if (input.id !== draftId || input.conversationId !== conversationId)
    return fault("claim", "scope_mismatch", "Draft payload is outside the claimed scope")
  if (typeof input.text !== "string" || input.text.trim().length === 0
    || input.text.includes("\0") || !validUtf16(input.text)
    || Buffer.byteLength(input.text, "utf8") > MAX_TEXT_BYTES)
    return fault("claim", "invalid_draft_input", "Draft text is empty, malformed or too long")
  return "sha256:" + createHash("sha256").update(JSON.stringify({
    id: draftId, conversationId, text: input.text,
  }), "utf8").digest("hex")
}

function validatedClaim(raw: unknown): ClaimRow {
  const value = exact(raw, ["backendId", "userId", "clientId", "conversationId",
    "requestId", "draftId", "draftInput"], "claim")
  const backendId = identifier("claim", value.backendId, "backendId", MAX_OTHER_ID_BYTES)
  const userId = identifier("claim", value.userId, "userId", MAX_OTHER_ID_BYTES)
  const clientId = identifier("claim", value.clientId, "clientId", MAX_OTHER_ID_BYTES)
  const conversationId = identifier("claim", value.conversationId,
    "conversationId", MAX_OTHER_ID_BYTES)
  const requestId = identifier("claim", value.requestId, "requestId", MAX_OTHER_ID_BYTES)
  const draftId = identifier("claim", value.draftId, "draftId", MAX_DRAFT_ID_BYTES)
  return {
    backend_id: backendId, conversation_id: conversationId, draft_id: draftId,
    user_id: userId, client_id: clientId, request_id: requestId,
    fingerprint: canonicalDraft(value.draftInput, draftId, conversationId),
  }
}

function validatedLookup(raw: unknown, operation: string): DraftIdLookup {
  const value = exact(raw, ["backendId", "conversationId", "draftId"], operation)
  return {
    backendId: identifier(operation, value.backendId, "backendId", MAX_OTHER_ID_BYTES),
    conversationId: identifier(operation, value.conversationId,
      "conversationId", MAX_OTHER_ID_BYTES),
    draftId: identifier(operation, value.draftId, "draftId", MAX_DRAFT_ID_BYTES),
  }
}

function validatedConfirmation(raw: unknown): ConfirmationRow {
  const operation = "claim_confirmation"
  const value = exact(raw, ["backendId", "conversationId", "draftId",
    "userId", "clientId", "requestId"], operation)
  return {
    backend_id: identifier(operation, value.backendId, "backendId", MAX_OTHER_ID_BYTES),
    conversation_id: identifier(operation, value.conversationId,
      "conversationId", MAX_OTHER_ID_BYTES),
    draft_id: identifier(operation, value.draftId, "draftId", MAX_DRAFT_ID_BYTES),
    user_id: identifier(operation, value.userId, "userId", MAX_OTHER_ID_BYTES),
    client_id: identifier(operation, value.clientId, "clientId", MAX_OTHER_ID_BYTES),
    request_id: identifier(operation, value.requestId, "requestId", MAX_OTHER_ID_BYTES),
  }
}

function publicClaim(row: ClaimRow): DraftIdClaim {
  return {
    backendId: row.backend_id, conversationId: row.conversation_id,
    draftId: row.draft_id, userId: row.user_id, clientId: row.client_id,
    requestId: row.request_id, fingerprint: row.fingerprint,
  }
}

function publicConfirmation(row: ConfirmationRow): DraftIdConfirmation {
  return {
    backendId: row.backend_id, conversationId: row.conversation_id,
    draftId: row.draft_id, userId: row.user_id,
    clientId: row.client_id, requestId: row.request_id,
  }
}

function sqliteBusy(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object") return false
  const error = cause as { errcode?: unknown; message?: unknown }
  if (typeof error.errcode === "number" && [5, 6].includes(error.errcode & 0xff))
    return true
  return typeof error.message === "string"
    && /(?:database|schema) is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)/i.test(error.message)
}

/** A fresh database's WAL PRAGMA may race with another opener before busy_timeout applies. */
function establishWal(db: DatabaseSync): void {
  const waitCell = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }
      if (mode.journal_mode.toLowerCase() === "wal") return
      const switched = db.prepare("PRAGMA journal_mode=WAL").get() as { journal_mode: string }
      if (switched.journal_mode.toLowerCase() === "wal") return
      return fault("open", "storage_unavailable", "SQLite refused WAL journal mode")
    } catch (cause) {
      if (!sqliteBusy(cause) || attempt === 119) throw cause
      Atomics.wait(waitCell, 0, 0, 25)
    }
  }
}

export type DraftIdLedger = Readonly<{
  claim(input: DraftIdClaimInput): DraftIdClaimResult
  lookup(query: DraftIdLookup): DraftIdClaim | null
  claimConfirmation(input: DraftIdConfirmationInput): DraftIdConfirmationResult
  lookupConfirmation(query: DraftIdLookup): DraftIdConfirmation | null
  close(): void
}>

/**
 * Persist a Draft ID before submitting queue_draft to the Gateway. If admission
 * fails after this commit, the claim remains reserved. It is never proof that
 * native confirm_draft reached a Session Request, or that retrying is safe.
 */
export function openDraftIdLedger(dbFile: string): DraftIdLedger {
  if (typeof dbFile !== "string" || !isAbsolute(dbFile)
    || dbFile.includes("\0") || dbFile.length > 4096 || !validUtf16(dbFile))
    return fault("open", "invalid_argument", "Expected an absolute SQLite path")

  try { mkdirSync(dirname(dbFile), { recursive: true }) }
  catch (cause) {
    return fault("open", "storage_unavailable", "Cannot create draft ledger directory", cause)
  }
  let db: DatabaseSync
  try { db = new DatabaseSync(dbFile, { timeout: 15_000 }) }
  catch (cause) { return fault("open", "storage_unavailable", "Cannot open draft ledger", cause) }

  let stage = "busy_timeout"
  try {
    db.exec("PRAGMA busy_timeout=15000")
    stage = "wal_mode"
    establishWal(db)
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA max_page_count=262144")
    stage = "schema_lock"
    db.exec("BEGIN IMMEDIATE")
    stage = "schema"
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
    if (version !== 0 && version !== 1 && version !== 2)
      fault("open", "schema_mismatch", "Unknown draft ledger schema version")
    db.exec([
      "CREATE TABLE IF NOT EXISTS ledger_meta(name TEXT PRIMARY KEY,value TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS ledger_counts(name TEXT PRIMARY KEY,value INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS draft_claims("
        + "backend_id TEXT NOT NULL,conversation_id TEXT NOT NULL,draft_id TEXT NOT NULL,"
        + "user_id TEXT NOT NULL,client_id TEXT NOT NULL,request_id TEXT NOT NULL,"
        + "fingerprint TEXT NOT NULL,"
        + "PRIMARY KEY(backend_id,conversation_id,draft_id),"
        + "UNIQUE(backend_id,user_id,client_id,conversation_id,request_id))",
    ].join(";") + ";")
    const format = db.prepare("SELECT value FROM ledger_meta WHERE name='format'")
      .get() as { value: string } | undefined
    if ((version === 0 && format !== undefined)
      || (version === 1 && format?.value !== FORMAT_V1)
      || (version === 2 && format?.value !== FORMAT_V2))
      fault("open", "schema_mismatch", "SQLite file belongs to another ledger version")
    db.prepare("INSERT OR IGNORE INTO ledger_counts(name,value) VALUES ('claims',0)").run()
    if (version !== 2) {
      // The V1 queue table and rows are untouched. Schema and format marker
      // advance in the *same* IMMEDIATE transaction as the new confirm table.
      db.exec("CREATE TABLE draft_confirmations("
        + "backend_id TEXT NOT NULL,conversation_id TEXT NOT NULL,draft_id TEXT NOT NULL,"
        + "user_id TEXT NOT NULL,client_id TEXT NOT NULL,request_id TEXT NOT NULL,"
        + "PRIMARY KEY(backend_id,conversation_id,draft_id),"
        + "UNIQUE(backend_id,conversation_id,request_id),"
        + "FOREIGN KEY(backend_id,conversation_id,draft_id)"
        + " REFERENCES draft_claims(backend_id,conversation_id,draft_id))")
      if (version === 0)
        db.prepare("INSERT INTO ledger_meta(name,value) VALUES ('format',?)").run(FORMAT_V2)
      else
        db.prepare("UPDATE ledger_meta SET value=? WHERE name='format'").run(FORMAT_V2)
      db.prepare("INSERT INTO ledger_counts(name,value) VALUES ('confirmations',0)").run()
      db.exec("PRAGMA user_version=2")
    } else {
      // A V2 file without its confirmation table/counter must fail closed;
      // recreating it would silently forget permanent confirmation claims.
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table'"
        + " AND name='draft_confirmations'").get()
      const count = db.prepare("SELECT value FROM ledger_counts WHERE name='confirmations'").get()
      if (!table || !count)
        fault("open", "schema_mismatch", "V2 confirmation state is missing")
    }
    stage = "commit"
    db.exec("COMMIT")
  } catch (cause) {
    if (db.isTransaction) {
      try { db.exec("ROLLBACK") } catch { /* Preserve initialization failure. */ }
    }
    try { db.close() } catch { /* Preserve initialization failure. */ }
    if (cause instanceof DraftIdLedgerFault) throw cause
    return fault("open", "storage_unavailable", "Cannot initialize draft ledger at " + stage, cause)
  }

  let closed = false
  function live(operation: string): void {
    if (closed) fault(operation, "closed", "Draft ledger is closed")
  }
  function selectClaim(backendId: string, conversationId: string,
    draftId: string): ClaimRow | null {
    return (db.prepare("SELECT * FROM draft_claims"
      + " WHERE backend_id=? AND conversation_id=? AND draft_id=?")
      .get(backendId, conversationId, draftId) as ClaimRow | undefined) ?? null
  }
  function selectConfirmation(backendId: string, conversationId: string,
    draftId: string): ConfirmationRow | null {
    return (db.prepare("SELECT * FROM draft_confirmations"
      + " WHERE backend_id=? AND conversation_id=? AND draft_id=?")
      .get(backendId, conversationId, draftId) as ConfirmationRow | undefined) ?? null
  }
  function read<T>(operation: string, fn: () => T): T {
    live(operation)
    try { return fn() }
    catch (cause) {
      if (cause instanceof DraftIdLedgerFault) throw cause
      return fault(operation, "storage_unavailable", "Draft ledger read failed", cause)
    }
  }
  function transaction<T>(operation: string, fn: () => T): T {
    live(operation)
    try { db.exec("BEGIN IMMEDIATE") }
    catch (cause) { return fault(operation, "storage_unavailable", "Cannot lock draft ledger", cause) }
    try {
      const value = fn()
      db.exec("COMMIT")
      return value
    } catch (cause) {
      try { if (db.isTransaction) db.exec("ROLLBACK") }
      catch { /* Preserve original failure; never guess whether commit occurred. */ }
      if (cause instanceof DraftIdLedgerFault) throw cause
      return fault(operation, "storage_unavailable", "Draft ledger transaction failed", cause)
    }
  }

  return {
    claim(input: DraftIdClaimInput): DraftIdClaimResult {
      const candidate = validatedClaim(input)
      return transaction("claim", () => {
        const existing = selectClaim(candidate.backend_id,
          candidate.conversation_id, candidate.draft_id)
        if (existing) {
          if (existing.user_id !== candidate.user_id
            || existing.client_id !== candidate.client_id
            || existing.request_id !== candidate.request_id)
            return fault("claim", "duplicate_identity", "Draft ID belongs to a different request")
          if (existing.fingerprint !== candidate.fingerprint)
            return fault("claim", "body_mismatch", "Draft input differs from immutable claim")
          return { status: "existing" as const, ...publicClaim(existing) }
        }
        const alias = db.prepare("SELECT draft_id FROM draft_claims WHERE"
          + " backend_id=? AND user_id=? AND client_id=? AND conversation_id=? AND request_id=?")
          .get(candidate.backend_id, candidate.user_id, candidate.client_id,
            candidate.conversation_id, candidate.request_id) as { draft_id: string } | undefined
        if (alias)
          return fault("claim", "duplicate_identity", "Request ID belongs to a different draft")
        const claims = db.prepare("SELECT value FROM ledger_counts WHERE name='claims'")
          .get() as { value: number }
        if (claims.value >= MAX_CLAIMS)
          return fault("claim", "retention_full", "Immutable draft reservation capacity reached")
        db.prepare("INSERT INTO draft_claims"
          + "(backend_id,conversation_id,draft_id,user_id,client_id,request_id,fingerprint)"
          + " VALUES (?,?,?,?,?,?,?)")
          .run(candidate.backend_id, candidate.conversation_id, candidate.draft_id,
            candidate.user_id, candidate.client_id, candidate.request_id, candidate.fingerprint)
        db.prepare("UPDATE ledger_counts SET value=value+1 WHERE name='claims'").run()
        return { status: "claimed" as const, ...publicClaim(candidate) }
      })
    },
    lookup(query: DraftIdLookup): DraftIdClaim | null {
      const key = validatedLookup(query, "lookup")
      return read("lookup", () => {
        const row = selectClaim(key.backendId, key.conversationId, key.draftId)
        return row ? publicClaim(row) : null
      })
    },
    /** Irreversible reservation, never settled by an HTTP acceptance receipt. */
    claimConfirmation(input: DraftIdConfirmationInput): DraftIdConfirmationResult {
      const candidate = validatedConfirmation(input)
      return transaction("claim_confirmation", () => {
        const queued = selectClaim(candidate.backend_id,
          candidate.conversation_id, candidate.draft_id)
        if (!queued)
          return fault("claim_confirmation", "missing_claim",
            "Confirmation requires a previously committed queue Draft claim")
        if (queued.user_id !== candidate.user_id)
          return fault("claim_confirmation", "scope_mismatch",
            "Confirmation belongs to a different queue Draft owner")
        // A different client is allowed when the Server has authenticated
        // it as another device of the original user. Queue owner is immutable.
        const existing = selectConfirmation(candidate.backend_id,
          candidate.conversation_id, candidate.draft_id)
        if (existing) {
          if (existing.user_id !== candidate.user_id
            || existing.client_id !== candidate.client_id
            || existing.request_id !== candidate.request_id)
            return fault("claim_confirmation", "duplicate_identity",
              "Confirmation is permanently owned by a different request or client")
          return { status: "existing" as const, ...publicConfirmation(existing) }
        }
        const alias = db.prepare("SELECT draft_id FROM draft_confirmations"
          + " WHERE backend_id=? AND conversation_id=? AND request_id=?")
          .get(candidate.backend_id, candidate.conversation_id,
            candidate.request_id) as { draft_id: string } | undefined
        if (alias)
          return fault("claim_confirmation", "duplicate_identity",
            "Confirmation request ID already owns a different Draft")
        const count = db.prepare("SELECT value FROM ledger_counts WHERE name='confirmations'")
          .get() as { value: number }
        if (count.value >= MAX_CONFIRMATIONS)
          return fault("claim_confirmation", "retention_full",
            "Immutable confirmation reservation capacity reached")
        db.prepare("INSERT INTO draft_confirmations"
          + "(backend_id,conversation_id,draft_id,user_id,client_id,request_id)"
          + " VALUES (?,?,?,?,?,?)")
          .run(candidate.backend_id, candidate.conversation_id, candidate.draft_id,
            candidate.user_id, candidate.client_id, candidate.request_id)
        db.prepare("UPDATE ledger_counts SET value=value+1 WHERE name='confirmations'").run()
        return { status: "claimed" as const, ...publicConfirmation(candidate) }
      })
    },
    lookupConfirmation(query: DraftIdLookup): DraftIdConfirmation | null {
      const key = validatedLookup(query, "lookup_confirmation")
      return read("lookup_confirmation", () => {
        const row = selectConfirmation(key.backendId, key.conversationId, key.draftId)
        return row ? publicConfirmation(row) : null
      })
    },
    close(): void {
      if (closed) return
      db.close()
      closed = true
    },
  }
}
