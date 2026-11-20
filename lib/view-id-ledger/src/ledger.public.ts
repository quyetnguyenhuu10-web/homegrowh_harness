import { mkdirSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { DatabaseSync } from "node:sqlite"

export type ViewIdClaimInput = Readonly<{
  backendId: string
  conversationId: string
  viewId: string
  userId: string
  clientId: string
}>

export type ViewIdLookupInput = Readonly<{
  backendId: string
  viewId: string
}>

export type ViewIdLifecycle = "claimed" | "opened" | "paging" | "released"

/** Server-owned paging request identity, never a promise of Native execution. */
export type ViewIdPageInput = ViewIdClaimInput & Readonly<{
  requestId: number
  direction: "older" | "newer"
}>

export type ViewIdLease = ViewIdClaimInput & Readonly<{
  lifecycle: ViewIdLifecycle
}>

export type ViewIdClaimResult = ViewIdLease & Readonly<{
  status: "claimed" | "existing"
}>

export type ViewIdMarkOpenedResult = ViewIdLease & Readonly<{
  status: "opened" | "existing"
}>

export type ViewIdMarkReleasedResult = ViewIdLease & Readonly<{
  status: "released" | "existing"
}>

export type ViewIdBeginPageResult = ViewIdLease & Readonly<{
  status: "paging"
  requestId: number
  direction: "older" | "newer"
}>

export type ViewIdFinishPageResult = ViewIdLease & Readonly<{
  status: "opened"
  requestId: number
  direction: "older" | "newer"
}>

export type ViewIdLedgerFaultType =
  | "invalid_argument" | "duplicate_identity" | "missing_claim"
  | "owner_mismatch" | "lifecycle_conflict" | "retention_full"
  | "schema_mismatch" | "storage_unavailable" | "closed"

/** Reusable source/operation/type/data/causes schema for cross-owner failures. */
export class ViewIdLedgerFault extends Error {
  readonly source = "view_id_ledger"
  readonly data: readonly unknown[] = []
  readonly causes: readonly unknown[]

  constructor(readonly operation: string, readonly type: ViewIdLedgerFaultType,
    message: string, underlying?: unknown) {
    super(message, underlying === undefined ? undefined : { cause: underlying })
    this.name = "ViewIdLedgerFault"
    this.causes = underlying === undefined ? [] : [underlying]
  }
}

const MAX_VIEW_ID_BYTES = 256
const MAX_ID_BYTES = 1024
const MAX_LEASES = 200_000
const MAX_PAGE_CLAIMS = 1_000_000
const FORMAT_V1 = "hh-view-id-ledger/v1"
const FORMAT_V2 = "hh-view-id-ledger/v2"
const TABLE_SCHEMA_V1 = "CREATE TABLE view_claims("
  + "backend_id TEXT NOT NULL,view_id TEXT NOT NULL,conversation_id TEXT NOT NULL,"
  + "user_id TEXT NOT NULL,client_id TEXT NOT NULL,"
  + "lifecycle TEXT NOT NULL CHECK(lifecycle IN ('claimed','opened','released')),"
  + "PRIMARY KEY(backend_id,view_id))"
const TABLE_SCHEMA_V2 = "CREATE TABLE view_claims("
  + "backend_id TEXT NOT NULL,view_id TEXT NOT NULL,conversation_id TEXT NOT NULL,"
  + "user_id TEXT NOT NULL,client_id TEXT NOT NULL,"
  + "lifecycle TEXT NOT NULL CHECK(lifecycle IN ('claimed','opened','paging','released')),"
  + "PRIMARY KEY(backend_id,view_id))"
const PAGE_TABLE_SCHEMA = "CREATE TABLE view_page_claims("
  + "backend_id TEXT NOT NULL,view_id TEXT NOT NULL,request_id INTEGER NOT NULL"
  + " CHECK(request_id>=1 AND request_id<=9007199254740991),"
  + "direction TEXT NOT NULL CHECK(direction IN ('older','newer')),"
  + "state TEXT NOT NULL CHECK(state IN ('pending','finished')),"
  + "PRIMARY KEY(backend_id,view_id,request_id),"
  + "FOREIGN KEY(backend_id,view_id) REFERENCES view_claims(backend_id,view_id))"
const PAGE_PENDING_INDEX = "CREATE UNIQUE INDEX view_pages_one_pending"
  + " ON view_page_claims(backend_id,view_id) WHERE state='pending'"

type ViewIdRow = {
  backend_id: string
  view_id: string
  conversation_id: string
  user_id: string
  client_id: string
  lifecycle: ViewIdLifecycle
}

type ViewPageRow = {
  request_id: number
  direction: "older" | "newer"
  state: "pending" | "finished"
}

function fault(operation: string, type: ViewIdLedgerFaultType,
  message: string, underlying?: unknown): never {
  throw new ViewIdLedgerFault(operation, type, message, underlying)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function exactObject(value: unknown, names: readonly string[],
  operation: string): Record<string, unknown> {
  if (!isPlainObject(value) || Reflect.ownKeys(value).length !== names.length
    || names.some(name => !Object.hasOwn(value, name)
      || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, name) ?? {}, "value")))
    return fault(operation, "invalid_argument", "Missing, accessor or unexpected field")
  return value
}

function validUtf16(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}

function identifier(operation: string, raw: unknown, label: string, maxBytes: number): string {
  if (typeof raw !== "string" || raw.trim().length === 0 || raw.includes("\0")
    || !validUtf16(raw) || Buffer.byteLength(raw, "utf8") > maxBytes)
    return fault(operation, "invalid_argument", `${label} must be nonempty valid UTF-8 within ${maxBytes} bytes`)
  return raw
}

function viewKey(input: unknown, operation: string): ViewIdLookupInput {
  const raw = exactObject(input, ["backendId", "viewId"], operation)
  return {
    backendId: identifier(operation, raw.backendId, "backendId", MAX_ID_BYTES),
    viewId: identifier(operation, raw.viewId, "viewId", MAX_VIEW_ID_BYTES),
  }
}

function viewOwner(input: unknown, operation: string): ViewIdRow {
  const raw = exactObject(input, ["backendId", "conversationId", "viewId",
    "userId", "clientId"], operation)
  return {
    backend_id: identifier(operation, raw.backendId, "backendId", MAX_ID_BYTES),
    conversation_id: identifier(operation, raw.conversationId, "conversationId", MAX_ID_BYTES),
    view_id: identifier(operation, raw.viewId, "viewId", MAX_VIEW_ID_BYTES),
    user_id: identifier(operation, raw.userId, "userId", MAX_ID_BYTES),
    client_id: identifier(operation, raw.clientId, "clientId", MAX_ID_BYTES),
    lifecycle: "claimed",
  }
}

function viewPage(input: unknown, operation: string): {
  owner: ViewIdRow
  requestId: number
  direction: "older" | "newer"
} {
  const raw = exactObject(input, ["backendId", "conversationId", "viewId",
    "userId", "clientId", "requestId", "direction"], operation)
  const owner: ViewIdRow = {
    backend_id: identifier(operation, raw.backendId, "backendId", MAX_ID_BYTES),
    conversation_id: identifier(operation, raw.conversationId, "conversationId", MAX_ID_BYTES),
    view_id: identifier(operation, raw.viewId, "viewId", MAX_VIEW_ID_BYTES),
    user_id: identifier(operation, raw.userId, "userId", MAX_ID_BYTES),
    client_id: identifier(operation, raw.clientId, "clientId", MAX_ID_BYTES),
    lifecycle: "claimed",
  }
  if (typeof raw.requestId !== "number" || !Number.isSafeInteger(raw.requestId)
    || raw.requestId <= 0)
    return fault(operation, "invalid_argument", "Page requestId must be a positive safe integer")
  if (raw.direction !== "older" && raw.direction !== "newer")
    return fault(operation, "invalid_argument", "Page direction must be older or newer")
  return { owner, requestId: raw.requestId, direction: raw.direction }
}

function toLease(row: ViewIdRow): ViewIdLease {
  return {
    backendId: row.backend_id, conversationId: row.conversation_id,
    viewId: row.view_id, userId: row.user_id,
    clientId: row.client_id, lifecycle: row.lifecycle,
  }
}

function sameOwner(left: ViewIdRow, right: ViewIdRow): boolean {
  return left.backend_id === right.backend_id
    && left.view_id === right.view_id
    && left.conversation_id === right.conversation_id
    && left.user_id === right.user_id
    && left.client_id === right.client_id
}

function sqliteBusy(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object") return false
  const sql = cause as { errcode?: unknown; message?: unknown }
  if (typeof sql.errcode === "number" && [5, 6].includes(sql.errcode & 0xff)) return true
  return typeof sql.message === "string"
    && /(?:database|schema) is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)/i.test(sql.message)
}

/** Only the brand-new DB journal-mode PRAGMA can race before busy_timeout works. */
function establishWal(db: DatabaseSync): void {
  const waiter = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const current = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }
      if (current.journal_mode.toLowerCase() === "wal") return
      const result = db.prepare("PRAGMA journal_mode=WAL").get() as { journal_mode: string }
      if (result.journal_mode.toLowerCase() === "wal") return
      return fault("open", "storage_unavailable", "SQLite rejected WAL journal mode")
    } catch (cause) {
      if (!sqliteBusy(cause) || attempt === 119) throw cause
      Atomics.wait(waiter, 0, 0, 25)
    }
  }
}

export type ViewIdLedger = Readonly<{
  claim(input: ViewIdClaimInput): ViewIdClaimResult
  lookup(input: ViewIdLookupInput): ViewIdLease | null
  markOpened(input: ViewIdClaimInput): ViewIdMarkOpenedResult
  beginPage(input: ViewIdPageInput): ViewIdBeginPageResult
  finishPage(input: ViewIdPageInput): ViewIdFinishPageResult
  markReleased(input: ViewIdClaimInput): ViewIdMarkReleasedResult
  close(): void
}>

/** Persist an immutable View identity BEFORE any Server-owned Native open. */
export function openViewIdLedger(dbFile: string): ViewIdLedger {
  if (typeof dbFile !== "string" || !isAbsolute(dbFile) || dbFile.includes("\0")
    || dbFile.length > 4096 || !validUtf16(dbFile))
    return fault("open", "invalid_argument", "Ledger path must be absolute, UTF-16 valid and bounded")
  try { mkdirSync(dirname(dbFile), { recursive: true }) }
  catch (cause) { return fault("open", "storage_unavailable", "Cannot create ledger directory", cause) }

  let db: DatabaseSync
  try { db = new DatabaseSync(dbFile, { timeout: 15_000 }) }
  catch (cause) { return fault("open", "storage_unavailable", "Cannot open View SQLite file", cause) }

  let initialization = "busy_timeout"
  try {
    db.exec("PRAGMA busy_timeout=15000")
    initialization = "wal"
    establishWal(db)
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA max_page_count=262144")
    initialization = "schema_lock"
    db.exec("BEGIN IMMEDIATE")
    initialization = "schema"
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
    if (version !== 0 && version !== 1 && version !== 2)
      fault("open", "schema_mismatch", "Unsupported View ledger schema version")
    if (version === 0) {
      const existing = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view','trigger')"
        + " AND name NOT LIKE 'sqlite_%' LIMIT 1").get()
      if (existing) fault("open", "schema_mismatch", "Unversioned SQLite data must not be overwritten")
      db.exec([
        "CREATE TABLE view_meta(name TEXT PRIMARY KEY,value TEXT NOT NULL)",
        "CREATE TABLE view_counts(name TEXT PRIMARY KEY,value INTEGER NOT NULL CHECK(value>=0))",
        TABLE_SCHEMA_V2,
        PAGE_TABLE_SCHEMA,
        PAGE_PENDING_INDEX,
      ].join(";") + ";")
      db.prepare("INSERT INTO view_meta(name,value) VALUES ('format',?)").run(FORMAT_V2)
      db.exec("INSERT INTO view_counts(name,value) VALUES ('claims',0);"
        + " INSERT INTO view_counts(name,value) VALUES ('pages',0); PRAGMA user_version=2")
    } else {
      const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table'"
        + " AND name='view_claims'").get() as { sql: string } | undefined
      const meta = db.prepare("SELECT value FROM view_meta WHERE name='format'")
        .get() as { value: string } | undefined
      const counted = db.prepare("SELECT value FROM view_counts WHERE name='claims'")
        .get() as { value: number } | undefined
      const expectedFormat = version === 1 ? FORMAT_V1 : FORMAT_V2
      const expectedTable = version === 1 ? TABLE_SCHEMA_V1 : TABLE_SCHEMA_V2
      if (meta?.value !== expectedFormat || table?.sql !== expectedTable || !counted
        || !Number.isSafeInteger(counted.value) || counted.value > MAX_LEASES)
        fault("open", "schema_mismatch", "Invalid or incomplete View ledger schema")
      const actual = (db.prepare("SELECT count(*) AS n FROM view_claims")
        .get() as { n: number }).n
      if (actual !== counted.value)
        fault("open", "schema_mismatch", "View ledger count does not match persisted leases")
      const allowed = version === 1 ? "('claimed','opened','released')"
        : "('claimed','opened','paging','released')"
      const malformed = db.prepare("SELECT 1 FROM view_claims"
        + " WHERE lifecycle NOT IN " + allowed + " LIMIT 1").get()
      if (malformed)
        fault("open", "schema_mismatch", "View ledger contains an invalid lifecycle")
      if (version === 1) {
        // Legacy V1 had no page records. Rebuild the View table with the new
        // CHECK constraint inside the same IMMEDIATE transaction as metadata.
        // A crash cannot commit a half-migrated or fabricated paging phase.
        const unexpectedPage = db.prepare("SELECT name FROM sqlite_master WHERE"
          + " name IN ('view_page_claims','view_pages_one_pending') LIMIT 1").get()
        const pagesCounter = db.prepare("SELECT name FROM view_counts WHERE name='pages'").get()
        if (unexpectedPage || pagesCounter)
          fault("open", "schema_mismatch", "V1 SQLite already contains unexpected paging state")
        db.exec("ALTER TABLE view_claims RENAME TO view_claims_v1")
        db.exec(TABLE_SCHEMA_V2)
        db.exec("INSERT INTO view_claims SELECT * FROM view_claims_v1")
        db.exec("DROP TABLE view_claims_v1")
        db.exec(PAGE_TABLE_SCHEMA)
        db.exec(PAGE_PENDING_INDEX)
        db.prepare("UPDATE view_meta SET value=? WHERE name='format'").run(FORMAT_V2)
        db.exec("INSERT INTO view_counts(name,value) VALUES ('pages',0); PRAGMA user_version=2")
      } else {
        const pages = db.prepare("SELECT sql FROM sqlite_master WHERE type='table'"
          + " AND name='view_page_claims'").get() as { sql: string } | undefined
        const index = db.prepare("SELECT sql FROM sqlite_master WHERE type='index'"
          + " AND name='view_pages_one_pending'").get() as { sql: string } | undefined
        const pageCount = db.prepare("SELECT value FROM view_counts WHERE name='pages'")
          .get() as { value: number } | undefined
        if (pages?.sql !== PAGE_TABLE_SCHEMA || index?.sql !== PAGE_PENDING_INDEX
          || !pageCount || !Number.isSafeInteger(pageCount.value)
          || pageCount.value > MAX_PAGE_CLAIMS)
          fault("open", "schema_mismatch", "V2 paging journal or counter is missing or malformed")
        const actualPages = (db.prepare("SELECT count(*) AS n FROM view_page_claims")
          .get() as { n: number }).n
        if (actualPages !== pageCount.value)
          fault("open", "schema_mismatch", "Paging journal count does not match persisted rows")
        const invalidPage = db.prepare("SELECT 1 FROM view_page_claims"
          + " WHERE state NOT IN ('pending','finished')"
          + " OR direction NOT IN ('older','newer')"
          + " OR request_id<1 OR request_id>9007199254740991 LIMIT 1").get()
        if (invalidPage)
          fault("open", "schema_mismatch", "Paging journal contains an invalid record")
        const badPhase = db.prepare("SELECT 1 FROM view_claims v WHERE"
          + " (v.lifecycle='paging' AND NOT EXISTS (SELECT 1 FROM view_page_claims p"
          + " WHERE p.backend_id=v.backend_id AND p.view_id=v.view_id AND p.state='pending'))"
          + " OR (v.lifecycle IN ('claimed','opened') AND EXISTS"
          + " (SELECT 1 FROM view_page_claims p WHERE p.backend_id=v.backend_id"
          + " AND p.view_id=v.view_id AND p.state='pending')) LIMIT 1").get()
        if (badPhase)
          fault("open", "schema_mismatch", "View lifecycle and page journal phases disagree")
        const brokenReference = db.prepare("PRAGMA foreign_key_check").get()
        if (brokenReference)
          fault("open", "schema_mismatch", "Paging journal contains an orphan View reference")
      }
    }
    initialization = "commit"
    db.exec("COMMIT")
  } catch (cause) {
    if (db.isTransaction) {
      try { db.exec("ROLLBACK") } catch { /* Preserve original failure. */ }
    }
    try { db.close() } catch { /* Preserve original failure. */ }
    if (cause instanceof ViewIdLedgerFault) throw cause
    return fault("open", "storage_unavailable", "Cannot initialize View SQLite at " + initialization, cause)
  }

  let closed = false
  const live = (operation: string): void => {
    if (closed) fault(operation, "closed", "View ledger was closed")
  }
  function rowFor(backend: string, view: string): ViewIdRow | null {
    return (db.prepare("SELECT * FROM view_claims WHERE backend_id=? AND view_id=?")
      .get(backend, view) as ViewIdRow | undefined) ?? null
  }
  function pageFor(backend: string, view: string, requestId: number): ViewPageRow | null {
    return (db.prepare("SELECT request_id,direction,state FROM view_page_claims"
      + " WHERE backend_id=? AND view_id=? AND request_id=?")
      .get(backend, view, requestId) as ViewPageRow | undefined) ?? null
  }
  function read<T>(operation: string, action: () => T): T {
    live(operation)
    try { return action() }
    catch (cause) {
      if (cause instanceof ViewIdLedgerFault) throw cause
      return fault(operation, "storage_unavailable", "View ledger read failed", cause)
    }
  }
  function transaction<T>(operation: string, action: () => T): T {
    live(operation)
    try { db.exec("BEGIN IMMEDIATE") }
    catch (cause) { return fault(operation, "storage_unavailable", "Cannot lock View SQLite", cause) }
    try {
      const result = action()
      db.exec("COMMIT")
      return result
    } catch (cause) {
      try { if (db.isTransaction) db.exec("ROLLBACK") }
      catch { /* Keep original failure: never infer whether a commit succeeded. */ }
      if (cause instanceof ViewIdLedgerFault) throw cause
      return fault(operation, "storage_unavailable", "View SQLite transaction failed", cause)
    }
  }
  function assertOwner(operation: string, candidate: ViewIdRow): ViewIdRow {
    const existing = rowFor(candidate.backend_id, candidate.view_id)
    if (!existing) return fault(operation, "missing_claim", "View identity has never been claimed")
    if (!sameOwner(existing, candidate))
      return fault(operation, "owner_mismatch", "View is permanently bound to another owner or conversation")
    return existing
  }
  function transition(operation: "mark_opened" | "mark_released",
    owner: ViewIdClaimInput): ViewIdMarkOpenedResult | ViewIdMarkReleasedResult {
    const candidate = viewOwner(owner, operation)
    return transaction(operation, () => {
      const current = assertOwner(operation, candidate)
      // mark_released commits server-side revocation BEFORE native cleanup.
      // 'released' is the terminal intent fence, not evidence of Backend ACK.
      const next: ViewIdLifecycle = operation === "mark_opened" ? "opened" : "released"
      if (current.lifecycle === next)
        return { status: "existing" as const, ...toLease(current) }
      if (current.lifecycle === "released")
        return fault(operation, "lifecycle_conflict", "Released View IDs cannot be reopened")
      if (operation === "mark_opened" && current.lifecycle !== "claimed")
        return fault(operation, "lifecycle_conflict", "View cannot return to opened")
      const result = db.prepare("UPDATE view_claims SET lifecycle=?"
        + " WHERE backend_id=? AND view_id=? AND lifecycle=?")
        .run(next, candidate.backend_id, candidate.view_id, current.lifecycle)
      if (result.changes !== 1)
        return fault(operation, "storage_unavailable", "View lifecycle update was not committed")
      return { status: next, ...toLease({ ...current, lifecycle: next }) }
    })
  }

  return {
    claim(input: ViewIdClaimInput): ViewIdClaimResult {
      const candidate = viewOwner(input, "claim")
      return transaction("claim", () => {
        const previous = rowFor(candidate.backend_id, candidate.view_id)
        if (previous) {
          if (!sameOwner(previous, candidate))
            return fault("claim", "duplicate_identity", "View ID is permanently owned")
          return { status: "existing" as const, ...toLease(previous) }
        }
        const count = (db.prepare("SELECT value FROM view_counts WHERE name='claims'")
          .get() as { value: number }).value
        if (count >= MAX_LEASES)
          return fault("claim", "retention_full", "Permanent View ID capacity reached")
        db.prepare("INSERT INTO view_claims(backend_id,view_id,conversation_id,"
          + "user_id,client_id,lifecycle) VALUES (?,?,?,?,?,?)")
          .run(candidate.backend_id, candidate.view_id, candidate.conversation_id,
            candidate.user_id, candidate.client_id, candidate.lifecycle)
        db.prepare("UPDATE view_counts SET value=value+1 WHERE name='claims'").run()
        return { status: "claimed" as const, ...toLease(candidate) }
      })
    },
    lookup(input: ViewIdLookupInput): ViewIdLease | null {
      const key = viewKey(input, "lookup")
      return read("lookup", () => {
        const previous = rowFor(key.backendId, key.viewId)
        return previous ? toLease(previous) : null
      })
    },
    markOpened(input: ViewIdClaimInput): ViewIdMarkOpenedResult {
      return transition("mark_opened", input) as ViewIdMarkOpenedResult
    },
    /**
     * Fence a state-mutating Native page BEFORE invoking it. Never return
     * `existing` from this operation: replay after lost ACK is unsafe.
     */
    beginPage(input: ViewIdPageInput): ViewIdBeginPageResult {
      const request = viewPage(input, "begin_page")
      return transaction("begin_page", () => {
        const current = assertOwner("begin_page", request.owner)
        const prior = pageFor(current.backend_id, current.view_id, request.requestId)
        if (prior) {
          if (prior.direction !== request.direction)
            return fault("begin_page", "duplicate_identity",
              "Page request ID is permanently bound to a different direction")
          return fault("begin_page", "lifecycle_conflict",
            "Page request has already been committed; Native replay is forbidden")
        }
        if (current.lifecycle !== "opened")
          return fault("begin_page", "lifecycle_conflict",
            "Only an opened View without a pending page can begin paging")
        const count = (db.prepare("SELECT value FROM view_counts WHERE name='pages'")
          .get() as { value: number }).value
        if (count >= MAX_PAGE_CLAIMS)
          return fault("begin_page", "retention_full", "Immutable page request capacity reached")
        db.prepare("INSERT INTO view_page_claims"
          + "(backend_id,view_id,request_id,direction,state) VALUES (?,?,?,?,'pending')")
          .run(current.backend_id, current.view_id, request.requestId, request.direction)
        const updated = db.prepare("UPDATE view_claims SET lifecycle='paging'"
          + " WHERE backend_id=? AND view_id=? AND lifecycle='opened'")
          .run(current.backend_id, current.view_id)
        if (updated.changes !== 1)
          return fault("begin_page", "storage_unavailable", "Could not reserve View paging state")
        db.prepare("UPDATE view_counts SET value=value+1 WHERE name='pages'").run()
        return {
          status: "paging" as const, ...toLease({ ...current, lifecycle: "paging" }),
          requestId: request.requestId, direction: request.direction,
        }
      })
    },
    /** Called only after receiving the trusted exact Native page result. */
    finishPage(input: ViewIdPageInput): ViewIdFinishPageResult {
      const request = viewPage(input, "finish_page")
      return transaction("finish_page", () => {
        const current = assertOwner("finish_page", request.owner)
        if (current.lifecycle !== "paging")
          return fault("finish_page", "lifecycle_conflict",
            "Only an unresolved paging View can accept a trusted Native page result")
        const prior = pageFor(current.backend_id, current.view_id, request.requestId)
        if (!prior || prior.direction !== request.direction || prior.state !== "pending")
          return fault("finish_page", "duplicate_identity",
            "Page result does not match the in-flight immutable request")
        const changed = db.prepare("UPDATE view_page_claims SET state='finished' WHERE"
          + " backend_id=? AND view_id=? AND request_id=? AND direction=? AND state='pending'")
          .run(current.backend_id, current.view_id, request.requestId, request.direction)
        const resumed = db.prepare("UPDATE view_claims SET lifecycle='opened' WHERE"
          + " backend_id=? AND view_id=? AND lifecycle='paging'")
          .run(current.backend_id, current.view_id)
        if (changed.changes !== 1 || resumed.changes !== 1)
          return fault("finish_page", "storage_unavailable",
            "Cannot commit the exact Native paging completion")
        return {
          status: "opened" as const, ...toLease({ ...current, lifecycle: "opened" }),
          requestId: request.requestId, direction: request.direction,
        }
      })
    },
    markReleased(input: ViewIdClaimInput): ViewIdMarkReleasedResult {
      return transition("mark_released", input) as ViewIdMarkReleasedResult
    },
    close(): void {
      if (closed) return
      db.close()
      closed = true
    },
  }
}
