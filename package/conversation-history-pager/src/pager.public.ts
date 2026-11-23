import { lstat, readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serialize } from "node:v8";

/** An immutable snapshot of the two edge row IDs on the CURRENT page. */
export type PageCursor = { firstRowId: string; lastRowId: string };
export type HistoryRow = { id: string; ordinal: string; row: unknown };
export type HistoryPage = {
  rows: HistoryRow[];
  currentPage: PageCursor | null;
  hasOld: boolean;
  hasNew: boolean;
  /** False when the display projection is a valid, but not yet caught-up, DB prefix. */
  caughtUp: boolean;
};

export class HistoryPagerError extends Error {
  constructor(public readonly code: "INVALID_ARGUMENT" | "INVALID_CURSOR" | "INVALID_STORAGE" |
    "DATABASE_NOT_FOUND" | "CACHE_NOT_MATERIALIZED", message: string) {
    super(message);
    this.name = "HistoryPagerError";
  }
}

const PAGE_SIZE = 120;
const PAGE_BYTES = 6 * 1024 * 1024;
const ROW_BYTES = 12 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function component(value: string, name: string): string {
  if (typeof value !== "string" || !value || value === "." || value === ".." ||
      /[\\/:\x00-\x1f]/.test(value)) {
    throw new HistoryPagerError("INVALID_ARGUMENT", `Invalid ${name}`);
  }
  return value;
}

function dbFilename(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 255 || value === "." || value === ".." ||
      /[\\/<>:"|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value) ||
      /^(repo\.json|database_owner\.json)$/i.test(value) || /(-wal|-shm|-journal)$/i.test(value) ||
      /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value)) {
    throw new HistoryPagerError("INVALID_STORAGE", "Unsafe conversation database filename");
  }
  return value;
}

async function existingDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new HistoryPagerError("INVALID_STORAGE", `Expected a real directory: ${path}`);
}

async function locate(conversationId: string, repo: string, dbPath: string,
  catalogDbPath?: string): Promise<string> {
  component(conversationId, "conversationId");
  // A blank repo selects the new root-backend flat catalog. The repository
  // link is independently owned by Chat Workspace and must not participate in
  // conversation history file lookup.
  if (typeof repo !== "string")
    throw new HistoryPagerError("INVALID_ARGUMENT", "repo must be a string");
  if (typeof dbPath !== "string" || !dbPath.trim())
    throw new HistoryPagerError("INVALID_ARGUMENT", "dbPath must be a nonempty directory");

  // repo is either the directory name stored under dbPath or the full repository
  // path, which resolves to its basename. No file path can escape dbPath.
  const flat = repo === "";
  const repoName = flat ? "" : component(isAbsolute(repo) ? basename(resolve(repo)) : repo, "repo");
  const root = resolve(dbPath);
  const repoDirectory = flat ? root : join(root, repoName);
  const conversationDirectory = join(repoDirectory, conversationId);
  await existingDirectory(root);
  await existingDirectory(repoDirectory);
  await existingDirectory(conversationDirectory);

  let metadata: Record<string, unknown>;
  if (flat) {
    // Root backend owns this catalog; neither repo.json nor a workspace link
    // is needed to identify a persisted conversation or its database filename.
    const indexPath = resolve(catalogDbPath ?? join(root, "catalog.sqlite"));
    const indexRelative = relative(root, indexPath);
    if (!indexRelative || indexRelative === ".." || indexRelative.startsWith(`..${sep}`)
      || isAbsolute(indexRelative))
      throw new HistoryPagerError("INVALID_STORAGE", "Root catalog must remain inside the conversation root");
    const info = await lstat(indexPath);
    if (!info.isFile() || info.isSymbolicLink())
      throw new HistoryPagerError("INVALID_STORAGE", "Root catalog must be a regular SQLite file");
    const catalog = new DatabaseSync(indexPath, { readOnly: true });
    try {
      const entry = catalog.prepare("SELECT database_file FROM conversations WHERE id = ?").get(conversationId);
      if (!entry || typeof entry.database_file !== "string")
        throw new HistoryPagerError("INVALID_STORAGE", "Conversation is missing from the root catalog");
      metadata = { conversation_id: conversationId, database_file: entry.database_file };
    } finally { catalog.close(); }
  } else {
    const candidate: unknown = JSON.parse(await readFile(join(conversationDirectory, "repo.json"), "utf8"));
    if (!record(candidate) || candidate.conversation_id !== conversationId
      || !record(candidate.repository) || typeof candidate.repository.path !== "string") {
      throw new HistoryPagerError("INVALID_STORAGE", "Conversation metadata does not match the requested ID");
    }
    metadata = candidate;
  }
  if (!flat && isAbsolute(repo) && resolve((metadata.repository as { path: string }).path) !== resolve(repo))
    throw new HistoryPagerError("INVALID_STORAGE", "Conversation does not belong to the requested repository");

  let file: unknown = metadata.database_file ?? "conversation.db";
  try {
    const pointer: unknown = JSON.parse(await readFile(join(conversationDirectory, "database_owner.json"), "utf8"));
    if (!record(pointer)) throw new HistoryPagerError("INVALID_STORAGE", "Invalid database owner pointer");
    file = pointer.database_file;
  } catch (cause) {
    if (!record(cause) || cause.code !== "ENOENT") throw cause;
  }
  const filename = dbFilename(file);
  const fullPath = join(conversationDirectory, filename);
  try {
    const info = await lstat(fullPath);
    if (!info.isFile() || info.isSymbolicLink())
      throw new HistoryPagerError("INVALID_STORAGE", "Conversation DB must be a real file");
  } catch (cause) {
    if (record(cause) && cause.code === "ENOENT")
      throw new HistoryPagerError("DATABASE_NOT_FOUND", "Conversation has no persisted database");
    throw cause;
  }
  return fullPath;
}

type DbRow = { ordinal: bigint; row_id: string; row_json: string };
type SqliteStatement = {
  get(...parameters: (string | bigint | number)[]): Record<string, unknown> | null | undefined;
  all(...parameters: (string | bigint | number)[]): Record<string, unknown>[];
  setReadBigInts?(enabled: boolean): void;
  finalize?(): void;
};
type SqliteDatabase = {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
  close(): unknown;
};

function openReadOnlyDatabase(filename: string): SqliteDatabase {
  // SDK only reads an existing SQLite file in the Electron/Node runtime.
  return new DatabaseSync(filename, { readOnly: true }) as unknown as SqliteDatabase;
}

function readBigInts(statement: SqliteStatement): SqliteStatement {
  if (statement.setReadBigInts) statement.setReadBigInts(true);
  else throw new TypeError("SQLite driver does not support 64-bit keyset ordinals");
  return statement;
}

function decodeRow(raw: DbRow): HistoryRow {
  if (typeof raw.row_id !== "string" || typeof raw.row_json !== "string")
    throw new HistoryPagerError("INVALID_STORAGE", "Invalid DB display row");
  const row: unknown = JSON.parse(raw.row_json, (_key, value: unknown) => {
    if (record(value) && value.$hh_type === "bigint" && typeof value.value === "string")
      return BigInt(value.value);
    return value;
  });
  return { id: raw.row_id, ordinal: String(raw.ordinal), row };
}

function bounded(rows: DbRow[]): HistoryRow[] {
  const result: HistoryRow[] = [];
  let bytes = 0;
  for (const raw of rows) {
    const item = decodeRow(raw);
    // The durable page protocol has a byte budget in addition to row count.
    // Match Conversation Store's serialized page framing, not JSON text length.
    const size = serialize(item).byteLength + 64;
    if (size > ROW_BYTES) throw new HistoryPagerError("INVALID_STORAGE", "Display row exceeds byte budget");
    if (result.length && bytes + size > PAGE_BYTES) break;
    result.push(item);
    bytes += size;
  }
  return result;
}

async function query(conversationId: string, repo: string, dbPath: string,
  direction: "latest" | "old" | "new", cursor?: PageCursor,
  catalogDbPath?: string): Promise<HistoryPage> {
  const filename = await locate(conversationId, repo, dbPath, catalogDbPath);
  // Strict read-only open: no cache sync, implicit schema creation, Session or RAM.
  const db = openReadOnlyDatabase(filename);
  const statements: SqliteStatement[] = [];
  const prepare = (sql: string): SqliteStatement => {
    const statement = db.prepare(sql);
    statements.push(statement);
    return statement;
  };
  try {
    db.exec("BEGIN");
    try {
      const allRows = (sql: string, ...args: (bigint | number | string)[]): DbRow[] => {
        const statement = readBigInts(prepare(sql));
        return statement.all(...args) as DbRow[];
      };
      const checkpoint = prepare(`SELECT source_revision, cached_revision, mutation_epoch,
        cached_mutation_epoch, terminal_revision, cached_terminal_revision
        FROM display_cache_version WHERE id = 1`).get();
      if (!checkpoint || checkpoint.cached_mutation_epoch === null ||
          checkpoint.cached_mutation_epoch !== checkpoint.mutation_epoch) {
        throw new HistoryPagerError("CACHE_NOT_MATERIALIZED", "Display cache is absent or invalidated");
      }

      let records: DbRow[];
      if (direction === "latest") {
        records = allRows(`SELECT ordinal, row_id, row_json FROM display_cache_rows
          ORDER BY ordinal DESC LIMIT ?`, PAGE_SIZE);
      } else {
        const anchorId = direction === "old" ? cursor?.firstRowId : cursor?.lastRowId;
        if (!anchorId || typeof anchorId !== "string")
          throw new HistoryPagerError("INVALID_ARGUMENT", "currentPage must contain both row boundaries");
        const anchorStatement = readBigInts(prepare("SELECT ordinal FROM display_cache_rows WHERE row_id = ?"));
        const anchor = anchorStatement.get(anchorId);
        if (!anchor || typeof anchor.ordinal !== "bigint")
          throw new HistoryPagerError("INVALID_CURSOR", "Page boundary was deleted or is not materialized");
        records = direction === "old"
          ? allRows(`SELECT ordinal, row_id, row_json FROM display_cache_rows
            WHERE ordinal < ? ORDER BY ordinal DESC LIMIT ?`, anchor.ordinal, PAGE_SIZE)
          : allRows(`SELECT ordinal, row_id, row_json FROM display_cache_rows
            WHERE ordinal > ? ORDER BY ordinal ASC LIMIT ?`, anchor.ordinal, PAGE_SIZE);
      }

      // Apply the size limit from the anchor outwards, then return all pages in
      // chronological order. Reversing BEFORE the byte cap would skip adjacent
      // rows on an older page with large render items.
      const page = bounded(records);
      if (direction !== "new") page.reverse();
      const first = page[0], last = page.at(-1);
      const firstOrd = first === undefined ? null : BigInt(first.ordinal);
      const lastOrd = last === undefined ? null : BigInt(last.ordinal);
      const hasOld = firstOrd !== null && prepare("SELECT 1 FROM display_cache_rows WHERE ordinal < ? LIMIT 1")
        .get(firstOrd) != null;
      const hasNew = lastOrd !== null && prepare("SELECT 1 FROM display_cache_rows WHERE ordinal > ? LIMIT 1")
        .get(lastOrd) != null;
      const result: HistoryPage = {
        rows: page,
        currentPage: first && last ? { firstRowId: first.id, lastRowId: last.id } : null,
        hasOld, hasNew,
        caughtUp: checkpoint.source_revision === checkpoint.cached_revision &&
          checkpoint.terminal_revision === checkpoint.cached_terminal_revision,
      };
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      db.exec("ROLLBACK");
      throw cause;
    }
  } finally {
    // Bun retains an open Windows file handle if a prepared statement survives
    // close(); finalize every statement before releasing its SQLite connection.
    try {
      for (const statement of statements) statement.finalize?.();
    } finally {
      db.close();
    }
  }
}

/** Read exactly one adjacent page from an already materialized DB cache. */
export async function loadPage(conversationId: string, repo: string, currentPage: PageCursor,
  direction: "new" | "old", dbPath: string, catalogDbPath?: string): Promise<HistoryPage> {
  if (direction !== "old" && direction !== "new")
    throw new HistoryPagerError("INVALID_ARGUMENT", "Direction must be new or old");
  if (!currentPage || typeof currentPage.firstRowId !== "string" ||
      !currentPage.firstRowId || typeof currentPage.lastRowId !== "string" || !currentPage.lastRowId)
    throw new HistoryPagerError("INVALID_ARGUMENT", "currentPage requires firstRowId and lastRowId");
  return query(conversationId, repo, dbPath, direction, currentPage, catalogDbPath);
}

/** Initial durable page; independent of a running Session. */
export async function loadLatestPage(conversationId: string, repo: string,
  dbPath: string, catalogDbPath?: string): Promise<HistoryPage> {
  return query(conversationId, repo, dbPath, "latest", undefined, catalogDbPath);
}
