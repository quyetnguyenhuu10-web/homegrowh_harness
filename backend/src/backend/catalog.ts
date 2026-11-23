/** Root backend owns flat conversation identity, titles and SQLite history paths.
 * Repository links, permissions, file locks and active models belong to Chat Workspace. */
import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, rename, rm } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { ProtocolError as HHError } from "@hh/desktop-protocol/types"

export type FlatConversationOwner = {
  id: string
  directory: string
  databaseFile: string
  title: string
}

export type StagedFlatDelete = {
  stagedPath: string
  rollback(): Promise<void>
  finalize(): Promise<void>
}

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/
const deleteTombstonePattern = /^\.flat-delete-(.+)-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const pathKey = (value: string) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value)

/** Error normalization is composed at the Public owner; catalog never loads
 * another package's runtime or assumes a second global error implementation. */
export function createCatalog(ports: {
  error(operation: string, message: string, data?: unknown[]): HHError
  normalizeError(cause: unknown, context: { source: string; operation: string; data?: unknown[] }): HHError
}) {
const { error, normalizeError: normalize_error } = ports

function fail(operation: string, message: string, data: unknown[] = []): never {
  throw error(operation, message, data)
}

function failure(operation: string, cause: unknown, data: unknown[] = []): never {
  throw normalize_error(cause, { source: "desktop", operation, data })
}

function checkedId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !idPattern.test(id))
    fail("catalog", "Invalid stored conversation ID", [{ id }])
}

function checkedDatabaseFilename(filename: unknown, directory: string): string {
  if (typeof filename !== "string" || filename.length < 1 || filename.length > 255
    || filename === "." || filename === ".." || /^(?:repo\.json|database_owner\.json)$/i.test(filename)
    || /[\\/<>:"|?*]/.test(filename) || [...filename].some(char => char.charCodeAt(0) < 32)
    || /[. ]$/.test(filename) || /(?:-wal|-shm|-journal)$/i.test(filename)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(filename))
    fail("catalog", "Unsafe conversation database filename", [{ directory, filename }])
  return filename
}

async function ownerDatabaseFile(directory: string, baseName: unknown): Promise<string> {
  let filename = checkedDatabaseFilename(baseName, directory)
  try {
    const pointer: unknown = JSON.parse(await readFile(join(directory, "database_owner.json"), "utf8"))
    if (!object(pointer)) fail("catalog", "Invalid active database pointer", [{ directory }])
    filename = checkedDatabaseFilename(pointer.database_file, directory)
  } catch (cause) {
    if (!object(cause) || cause.code !== "ENOENT") throw cause
  }
  return filename
}

async function checkedRootDirectory(conversationRoot: string): Promise<string> {
  if (!isAbsolute(conversationRoot)) fail("catalog", "Conversation root must be absolute", [{ conversationRoot }])
  const root = resolve(conversationRoot)
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink())
    fail("catalog", "Conversation root is not a real directory", [{ root }])
  return root
}

async function checkedDirectory(root: string, id: string): Promise<string> {
  checkedId(id)
  const directory = join(await checkedRootDirectory(root), id)
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink())
    fail("catalog", "Conversation storage is not a real directory", [{ directory }])
  return directory
}

async function openFlatDatabase(conversationRoot: string, catalogDbPath: string): Promise<DatabaseSync> {
  try {
    if (!isAbsolute(conversationRoot) || !isAbsolute(catalogDbPath))
      fail("catalog", "Conversation root and catalog database must be absolute paths",
        [{ conversationRoot, catalogDbPath }])
    const root = resolve(conversationRoot), databaseFile = resolve(catalogDbPath)
    const part = relative(root, databaseFile)
    if (!part || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
      fail("catalog", "Catalog SQLite path must be inside conversation root", [{ databaseFile, root }])
    await mkdir(root, { recursive: true })
    await checkedRootDirectory(root)
    await mkdir(dirname(databaseFile), { recursive: true })
    const actualParent = await realpath(dirname(databaseFile))
    const parentPart = relative(root, actualParent)
    if (parentPart === ".." || parentPart.startsWith(`..${sep}`) || isAbsolute(parentPart))
      fail("catalog", "Catalog SQLite parent escapes conversation root", [{ actualParent, root }])
    try {
      const existing = await lstat(databaseFile)
      if (!existing.isFile() || existing.isSymbolicLink())
        fail("catalog", "Catalog SQLite must be a real file", [{ databaseFile }])
    } catch (cause) {
      if (!object(cause) || cause.code !== "ENOENT") throw cause
    }
    const { DatabaseSync } = await import("node:sqlite")
    const database = new DatabaseSync(databaseFile, { timeout: 5000 })
    try {
      // A rollback journal is required for the Host's cross-owner ATTACH commit.
      database.exec("PRAGMA busy_timeout = 5000")
      database.exec("PRAGMA journal_mode = DELETE")
      database.exec("CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, database_file TEXT NOT NULL)")
    } catch (cause) { database.close(); throw cause }
    return database
  } catch (cause) { failure("catalog", cause, [{ conversationRoot, catalogDbPath }]) }
}

function indexed(database: DatabaseSync, id: string): boolean {
  return !!database.prepare("SELECT id FROM conversations WHERE id = ?").get(id)
}

/** Recover a staged deletion after a process crash: the committed root index
 * decides whether to restore a still-indexed owner or purge its tombstone.
 * Never infer owners from arbitrary folders. */
  const activeStages = new Set<string>()
  const activeKey = (root: string, id: string) => `${pathKey(root)}\0${id}`

  async function recoverFlatDeletes(conversationRoot: string, catalogDbPath: string): Promise<void> {
    // Never interpret a missing/corrupt catalog as an intentionally empty
    // index: that would discard staged data after a lost catalog.sqlite file.
    await mkdir(conversationRoot, { recursive: true })
    const root = await checkedRootDirectory(conversationRoot)
    const stagedEntries = (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.name.startsWith(".flat-delete-"))
    if (!stagedEntries.length) return
    try {
      const indexFile = await lstat(catalogDbPath)
      if (!indexFile.isFile() || indexFile.isSymbolicLink())
        fail("catalog_recovery", "Cannot recover staged data without a real SQLite index", [{ catalogDbPath }])
    } catch (cause) {
      if (object(cause) && cause.code === "ENOENT")
        fail("catalog_recovery", "Cannot recover staged data without the original SQLite index",
          [{ catalogDbPath, staged: stagedEntries.map(entry => entry.name) }])
      throw cause
    }
    const database = await openFlatDatabase(conversationRoot, catalogDbPath)
    try {
      const indexedIds = new Set(database.prepare("SELECT id FROM conversations").all().map(row => {
        checkedId(row.id)
        return row.id
      }))
      for (const entry of stagedEntries) {
        const match = deleteTombstonePattern.exec(entry.name)
        if (!match || !idPattern.test(match[1]))
          fail("catalog_recovery", "Invalid staged conversation directory name", [{ name: entry.name }])
        const id = match[1]
        if (activeStages.has(activeKey(root, id))) continue
        const stagedPath = join(root, entry.name), directory = join(root, id)
        const info = await lstat(stagedPath)
        if (!entry.isDirectory() || !info.isDirectory() || info.isSymbolicLink())
          fail("catalog_recovery", "Staged conversation is not a real directory", [{ stagedPath }])
        if (indexedIds.has(id)) {
          // The cross-owner index transaction was not committed; keep all data.
          try {
            await lstat(directory)
            fail("catalog_recovery", "Both live and staged conversation directories exist",
              [{ id, directory, stagedPath }])
          } catch (cause) {
            if (!object(cause) || cause.code !== "ENOENT") throw cause
          }
          await rename(stagedPath, directory)
        } else {
          // Both SQLite indices were committed as deleted. Only the staged
          // physical data remains to be finalized.
          await rm(stagedPath, { recursive: true })
        }
      }
    } catch (cause) { failure("catalog_recovery", cause, [{ conversationRoot, catalogDbPath }]) }
    finally { database.close() }
  }

  async function readFlatCatalog(conversationRoot: string, catalogDbPath: string): Promise<FlatConversationOwner[]> {
    await recoverFlatDeletes(conversationRoot, catalogDbPath)
    const database = await openFlatDatabase(conversationRoot, catalogDbPath)
    try {
      const rows = database.prepare("SELECT id, title, database_file FROM conversations ORDER BY rowid").all()
      const owners: FlatConversationOwner[] = []
      for (const row of rows) {
        checkedId(row.id)
        if (typeof row.title !== "string" || !row.title.trim() || row.title.length > 100 || row.title.includes("\0"))
          fail("catalog", "Invalid stored conversation metadata", [{ id: row.id }])
        const directory = await checkedDirectory(conversationRoot, row.id)
        const baseName = checkedDatabaseFilename(row.database_file, directory)
        owners.push({ id: row.id, directory, title: row.title,
          databaseFile: await ownerDatabaseFile(directory, baseName) })
      }
      return owners
    } catch (cause) { failure("catalog", cause, [{ catalogDbPath }]) }
    finally { database.close() }
  }

  async function createFlatConversation(conversationRoot: string, catalogDbPath: string,
    selectedId = "new"): Promise<FlatConversationOwner> {
    if (selectedId !== "new") checkedId(selectedId)
    const id = selectedId === "new" ? randomUUID() : selectedId
    const database = await openFlatDatabase(conversationRoot, catalogDbPath)
    const directory = join(resolve(conversationRoot), id)
    let created = false
    try {
      await checkedRootDirectory(conversationRoot)
      await mkdir(directory)
      created = true
      const owner: FlatConversationOwner = { id, directory, databaseFile: "conversation.db", title: "Cuộc trò chuyện mới" }
      database.prepare("INSERT INTO conversations(id,title,database_file) VALUES(?,?,?)")
        .run(id, owner.title, owner.databaseFile)
      return owner
    } catch (cause) {
      if (created) {
        try { await rm(directory, { recursive: true }) }
        catch (cleanup) {
          throw { ...error("create_conversation", "Creation and rollback both failed", [{ directory }]), causes: [
            normalize_error(cause, { source: "desktop", operation: "create_conversation" }),
            normalize_error(cleanup, { source: "desktop", operation: "rollback" }),
          ] }
        }
      }
      failure("create_conversation", cause, [{ directory }])
    } finally { database.close() }
  }

  async function renameFlatConversation(catalogDbPath: string, owner: FlatConversationOwner,
    title: string, expectedTitle?: string): Promise<string> {
    const nextTitle = title.trim()
    if (!nextTitle || nextTitle.length > 100 || nextTitle.includes("\0"))
      fail("rename_conversation", "Conversation title must contain 1 to 100 characters")
    checkedId(owner.id)
    const root = dirname(owner.directory)
    const database = await openFlatDatabase(root, catalogDbPath)
    try {
      // Automatic first-Send naming is a compare-and-swap. If a user renamed
      // the conversation while that Send was running, it must never overwrite
      // the user's chosen title. SQLite, not a stale in-memory catalog, owns
      // the comparison and mutation in one atomic statement.
      const updated = expectedTitle === undefined
        ? database.prepare("UPDATE conversations SET title=? WHERE id=?").run(nextTitle, owner.id)
        : database.prepare("UPDATE conversations SET title=? WHERE id=? AND title=?")
          .run(nextTitle, owner.id, expectedTitle)
      if (updated.changes !== 1) {
        if (expectedTitle === undefined)
          fail("rename_conversation", "Conversation no longer exists", [{ id: owner.id }])
        const previous = database.prepare("SELECT title FROM conversations WHERE id=?")
          .get(owner.id) as { title?: unknown } | undefined
        if (!previous || typeof previous.title !== "string")
          fail("rename_conversation", "Conversation no longer exists", [{ id: owner.id }])
        return previous.title
      }
      return nextTitle
    } catch (cause) { failure("rename_conversation", cause, [{ id: owner.id }]) }
    finally { database.close() }
  }

  /** Stages the root directory without deleting or changing the root index.
   * Host owns the two-index transaction and calls rollback/finalize afterward. */
  async function stageFlatDelete(conversationRoot: string, catalogDbPath: string,
    owner: FlatConversationOwner): Promise<StagedFlatDelete> {
    checkedId(owner.id)
    const root = resolve(conversationRoot), directory = join(root, owner.id)
    if (pathKey(owner.directory) !== pathKey(directory))
      fail("delete_conversation", "Conversation path is outside its storage owner", [{ directory: owner.directory }])
    const key = activeKey(root, owner.id)
    if (activeStages.has(key)) fail("delete_conversation", "Conversation deletion is already staged", [{ id: owner.id }])
    activeStages.add(key)
    let stagedPath: string | undefined
    try {
      const database = await openFlatDatabase(conversationRoot, catalogDbPath)
      try {
        const row = database.prepare("SELECT database_file FROM conversations WHERE id=?").get(owner.id)
        if (!row) fail("delete_conversation", "Conversation no longer exists", [{ id: owner.id }])
        checkedDatabaseFilename(row.database_file, directory)
      } finally { database.close() }
      await checkedDirectory(root, owner.id)
      await ownerDatabaseFile(directory, owner.databaseFile)
      stagedPath = join(root, `.flat-delete-${owner.id}-${randomUUID()}`)
      await rename(directory, stagedPath)
      let settled = false
      const committed = async (): Promise<boolean> => {
        const database = await openFlatDatabase(root, catalogDbPath)
        try { return !indexed(database, owner.id) }
        finally { database.close() }
      }
      return {
        stagedPath,
        async rollback(): Promise<void> {
          if (settled) return
          if (await committed()) fail("delete_rollback", "Cannot restore a committed deletion", [{ id: owner.id }])
          try { await rename(stagedPath!, directory) }
          catch (cause) { failure("delete_rollback", cause, [{ directory, stagedPath }]) }
          settled = true
          activeStages.delete(key)
        },
        async finalize(): Promise<void> {
          if (settled) return
          if (!await committed()) fail("delete_finalize", "Root index still owns staged conversation", [{ id: owner.id }])
          try { await rm(stagedPath!, { recursive: true }) }
          catch (cause) { failure("delete_finalize", cause, [{ stagedPath }]) }
          settled = true
          activeStages.delete(key)
        },
      }
    } catch (cause) {
      activeStages.delete(key)
      failure("delete_conversation", cause, [{ directory, stagedPath }])
    }
  }

  /** Compatibility convenience for standalone callers. Host uses stageFlatDelete
   * with an atomic ATTACH commit across root and Chat Workspace indices. */
  async function removeFlatConversation(conversationRoot: string, catalogDbPath: string,
    owner: FlatConversationOwner): Promise<void> {
    const stage = await stageFlatDelete(conversationRoot, catalogDbPath, owner)
    let committed = false
    try {
      const database = await openFlatDatabase(conversationRoot, catalogDbPath)
      try {
        const result = database.prepare("DELETE FROM conversations WHERE id=?").run(owner.id)
        if (result.changes !== 1) fail("delete_conversation", "Conversation index changed during deletion", [{ id: owner.id }])
        committed = true
      } finally { database.close() }
      await stage.finalize()
    } catch (cause) {
      if (!committed) {
        try { await stage.rollback() }
        catch (cleanup) {
          throw { ...error("delete_conversation", "Deletion and rollback both failed", [{ id: owner.id }]), causes: [
            normalize_error(cause, { source: "desktop", operation: "delete_conversation" }),
            normalize_error(cleanup, { source: "desktop", operation: "delete_rollback" }),
          ] }
        }
      }
      failure("delete_conversation", cause, [{ id: owner.id, stagedPath: stage.stagedPath }])
    }
  }

  return { readFlatCatalog, createFlatConversation, renameFlatConversation, removeFlatConversation,
    stageFlatDelete, prepareFlatDelete: stageFlatDelete, recoverFlatDeletes }
}
