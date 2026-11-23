/**
 * Offline, non-destructive migration from the original repo-grouped conversation
 * directories into two independently-owned stores.
 *
 * Root backend:      <conversationRoot>/<id>/... plus catalog.sqlite
 * Chat Workspace:    <workspaceRoot>/<id>/repo.json + model_active.json
 *                    plus workspace.sqlite
 *
 * The old tree is never deleted. Copy destinations are verified before either
 * database index is committed. An interrupted run can be executed again.
 */
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/
const IGNORE_METADATA = new Set(["repo.json", "model_active.json", "conversation.json"])

function assert(condition, message) {
  if (!condition) throw new Error(`conversation migration: ${message}`)
}

function isWithin(parent, child) {
  const part = relative(parent, child)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

async function safeDirectory(path) {
  const entry = await lstat(path)
  assert(entry.isDirectory() && !entry.isSymbolicLink(), `not a real directory: ${path}`)
}

async function exists(path) {
  try { return await lstat(path) }
  catch (cause) { if (cause.code === "ENOENT") return null; throw cause }
}

async function checksum(path) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

async function compareFiles(source, target) {
  const before = await stat(source)
  const after = await stat(target)
  assert(before.isFile() && after.isFile() && before.size === after.size,
    `copied file differs: ${source} => ${target}`)
  assert(await checksum(source) === await checksum(target), `copied checksum differs: ${source}`)
}

async function copyTree(source, target, root = false) {
  await safeDirectory(source)
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (root && IGNORE_METADATA.has(entry.name)) continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    assert(!entry.isSymbolicLink(), `symlink rejected: ${from}`)
    if (entry.isDirectory()) await copyTree(from, to)
    else if (entry.isFile()) {
      // Source databases must be offline. Copying an active WAL is not a
      // consistent snapshot; never silently turn corruption into a migration.
      assert(!/(?:-wal|-shm|-journal)$/i.test(entry.name), `database is not checkpointed: ${from}`)
      await copyFile(from, to, constants.COPYFILE_EXCL)
      await compareFiles(from, to)
    } else assert(false, `unsupported filesystem entry: ${from}`)
  }
}

async function compareTree(source, target, root = false) {
  await safeDirectory(source)
  await safeDirectory(target)
  const expected = (await readdir(source, { withFileTypes: true }))
    .filter(item => !root || !IGNORE_METADATA.has(item.name))
  const actual = (await readdir(target, { withFileTypes: true }))
    .filter(item => !root || !IGNORE_METADATA.has(item.name))
  assert(expected.length === actual.length, `existing copy has different entries: ${target}`)
  for (const entry of expected) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    assert(!entry.isSymbolicLink(), `symlink rejected: ${from}`)
    const destination = actual.find(item => item.name === entry.name)
    assert(destination && destination.isDirectory() === entry.isDirectory()
      && destination.isFile() === entry.isFile(), `existing copy differs: ${to}`)
    if (entry.isDirectory()) await compareTree(from, to)
    else await compareFiles(from, to)
  }
}

function checkedDocument(raw, id, file) {
  let document
  try { document = JSON.parse(raw) }
  catch { throw Error(`conversation migration: invalid JSON ${file}`) }
  assert(document && typeof document === "object" && document.conversation_id === id
    && document.repository && typeof document.repository.path === "string"
    && isAbsolute(document.repository.path), `invalid repository metadata: ${file}`)
  if (document.chat_vendor !== undefined)
    assert(typeof document.chat_vendor?.extension_id === "string",
      `invalid vendor metadata: ${file}`)
  return document
}

async function legacyConversations(root, conversationRoot, workspaceRoot) {
  const found = []
  const ids = new Map()
  if (!await exists(root)) return found
  await safeDirectory(root)
  for (const repo of await readdir(root, { withFileTypes: true })) {
    if (!repo.isDirectory() || repo.name.startsWith(".")) continue
    const parent = join(root, repo.name)
    if (resolve(parent) === resolve(workspaceRoot)) continue
    await safeDirectory(parent)
    for (const item of await readdir(parent, { withFileTypes: true })) {
      if (!item.isDirectory()) continue
      const id = item.name
      const source = join(parent, id)
      const repositoryFile = join(source, "repo.json")
      if (!await exists(repositoryFile)) continue
      assert(IDENTIFIER.test(id), `invalid legacy conversation ID: ${id}`)
      await safeDirectory(source)
      const document = checkedDocument(await readFile(repositoryFile, "utf8"), id, repositoryFile)
      assert(!ids.has(id), `duplicate ID ${id} at ${source} and ${ids.get(id)}`)
      ids.set(id, source)
      assert(!isWithin(source, conversationRoot) && !isWithin(source, workspaceRoot),
        `target storage is inside a legacy conversation: ${source}`)
      found.push({ id, source, repositoryFile, document,
        originalRepo: repo.name, databaseFile: document.database_file ?? "conversation.db" })
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id))
}

async function ensureCopied(source, target, filterMetadata) {
  const ready = await exists(target)
  if (ready) {
    await compareTree(source, target, filterMetadata)
    return
  }
  const staging = join(dirname(target), `.migration-stage-${basename(target)}-${randomUUID()}`)
  try {
    await copyTree(source, staging, filterMetadata)
    await rename(staging, target)
  } catch (cause) {
    await rm(staging, { recursive: true, force: true })
    throw cause
  }
}

async function ensureWorkspaceCopied(record, target) {
  const expected = new Map([["repo.json", await readFile(record.repositoryFile)]])
  const modelFile = join(record.source, "model_active.json")
  if (await exists(modelFile)) expected.set("model_active.json", await readFile(modelFile))
  if (!await exists(target)) {
    const staging = join(dirname(target), `.migration-stage-workspace-${record.id}-${randomUUID()}`)
    try {
      await mkdir(staging, { recursive: true })
      for (const [name, bytes] of expected) await writeFile(join(staging, name), bytes, { flag: "wx" })
      await rename(staging, target)
    } catch (cause) { await rm(staging, { recursive: true, force: true }); throw cause }
  }
  await safeDirectory(target)
  for (const [name, bytes] of expected) {
    const result = await readFile(join(target, name))
    assert(bytes.equals(result), `workspace metadata differs: ${join(target, name)}`)
  }
}

function singleQuotedSql(path) { return `'${path.replaceAll("'", "''")}'` }

function openIndices(catalogDbFile, linksDbFile) {
  const catalog = new DatabaseSync(catalogDbFile, { timeout: 15000 })
  try {
    catalog.exec(`PRAGMA busy_timeout=15000; PRAGMA journal_mode=DELETE;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL,
        database_file TEXT NOT NULL
      );
      -- Receipts intentionally survive a later user deletion, so an unchanged
      -- legacy backup cannot resurrect deleted conversations on next startup.
      CREATE TABLE IF NOT EXISTS legacy_migration_receipts (
        id TEXT PRIMARY KEY NOT NULL, source_path TEXT NOT NULL
      );`)
    catalog.exec(`ATTACH DATABASE ${singleQuotedSql(linksDbFile)} AS workspace`)
    catalog.exec(`CREATE TABLE IF NOT EXISTS workspace.repository_links (
      conversation_id TEXT PRIMARY KEY NOT NULL,
      repository_path TEXT NOT NULL,
      repository_file TEXT NOT NULL,
      model_directory TEXT NOT NULL,
      chat_vendor_extension_id TEXT
    );`)
    return catalog
  } catch (cause) { catalog.close(); throw cause }
}

/** Preserve the old catalog's displayed first-user-message title fallback. */
async function legacyTitle(record) {
  if (typeof record.document.title === "string" && record.document.title.trim())
    return record.document.title.trim().slice(0, 100)
  let filename = record.databaseFile
  const pointerFile = join(record.source, "database_owner.json")
  if (await exists(pointerFile)) {
    const pointer = JSON.parse(await readFile(pointerFile, "utf8"))
    assert(pointer && typeof pointer.database_file === "string", `invalid database pointer: ${pointerFile}`)
    filename = pointer.database_file
  }
  assert(typeof filename === "string" && filename !== "." && filename !== ".."
    && !/[\\/:\0]/.test(filename), `invalid legacy database file: ${filename}`)
  const path = join(record.source, filename)
  if (!await exists(path)) return "Cuộc trò chuyện mới"
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare("SELECT data_json FROM events WHERE type='user_message' ORDER BY row_position ASC LIMIT 1").get()
    if (typeof row?.data_json === "string") {
      const content = JSON.parse(row.data_json)?.content
      if (typeof content === "string" && content.trim()) return content.trim().slice(0, 100)
    }
  } catch (cause) {
    // Existing historical databases without the canonical events table retain
    // the same safe default as conversations with no first user message.
    if (!String(cause?.message ?? "").includes("no such table: events")) throw cause
  } finally { db.close() }
  return "Cuộc trò chuyện mới"
}

/**
 * No deletion of the source. Migration must run with the Chat Workspace backend
 * stopped, before opening any new Sessions/writers. Default is dry run.
 */
export async function splitConversationStorage({ legacyRoot, conversationRoot,
  workspaceRoot, catalogDbFile = join(conversationRoot, "catalog.sqlite"),
  linksDbFile = join(workspaceRoot, "workspace.sqlite"), apply = false }) {
  for (const [name, value] of Object.entries({ legacyRoot, conversationRoot, workspaceRoot,
    catalogDbFile, linksDbFile })) assert(typeof value === "string" && isAbsolute(value),
    `${name} must be an absolute path`)
  legacyRoot = resolve(legacyRoot)
  conversationRoot = resolve(conversationRoot)
  workspaceRoot = resolve(workspaceRoot)
  catalogDbFile = resolve(catalogDbFile)
  linksDbFile = resolve(linksDbFile)
  assert(conversationRoot !== workspaceRoot, "backend and workspace storage must be separate")
  assert(catalogDbFile !== linksDbFile, "two owners cannot share one SQLite database")
  assert(isWithin(conversationRoot, catalogDbFile) && isWithin(workspaceRoot, linksDbFile),
    "each database must remain under its owner's storage root")
  const records = await legacyConversations(legacyRoot, conversationRoot, workspaceRoot)
  const result = { count: records.length, ids: records.map(item => item.id),
    catalogDbFile, linksDbFile, dryRun: !apply }
  if (!apply) return result
  // A fresh installation has no legacy records, but still needs both empty
  // SQLite indices and the migration receipt marker before Backend can start.
  await mkdir(conversationRoot, { recursive: true })
  await mkdir(workspaceRoot, { recursive: true })
  await safeDirectory(conversationRoot)
  await safeDirectory(workspaceRoot)
  const lockPath = join(conversationRoot, ".split-conversations.lock")
  const lock = await open(lockPath, "wx")
  try {
    await mkdir(dirname(catalogDbFile), { recursive: true })
    await mkdir(dirname(linksDbFile), { recursive: true })
    const db = openIndices(catalogDbFile, linksDbFile)
    try {
      const lookupCatalog = db.prepare("SELECT title,database_file FROM conversations WHERE id=?")
      const lookupLink = db.prepare("SELECT repository_path,repository_file,model_directory,chat_vendor_extension_id FROM workspace.repository_links WHERE conversation_id=?")
      const lookupReceipt = db.prepare("SELECT source_path FROM legacy_migration_receipts WHERE id=?")
      const newlyCopied = []
      const alreadyIndexed = []
      for (const record of records) {
        const existing = lookupCatalog.get(record.id)
        const link = lookupLink.get(record.id)
        assert(Boolean(existing) === Boolean(link), `incomplete two-database migration for ${record.id}`)
        const flat = join(conversationRoot, record.id)
        const workspace = join(workspaceRoot, record.id)
        const receipt = lookupReceipt.get(record.id)
        if (receipt) {
          assert(receipt.source_path === record.source,
            `legacy migration ID ${record.id} was imported from a different source`)
          // BOTH absent means this conversation was deliberately deleted after
          // migration. Never import its old backup again. Both present means
          // a normal restart or an interrupted staged deletion needing recovery.
          continue
        }
        if (existing && link) {
          // Migration already committed. Never compare old source bytes with
          // the LIVE new conversation: history, permissions and model choice
          // will legitimately evolve after cutover.
          assert(existing.database_file === record.databaseFile
            && link.repository_file === join(workspace, "repo.json")
            && link.model_directory === workspace,
            `existing migrated metadata conflict for ${record.id}`)
          alreadyIndexed.push(record)
          continue
        }
        await ensureCopied(record.source, flat, true)
        await ensureWorkspaceCopied(record, workspace)
        newlyCopied.push({ ...record, title: await legacyTitle(record) })
      }
      db.exec("BEGIN IMMEDIATE")
      const insertCatalog = db.prepare(`INSERT INTO conversations(id,title,database_file)
        VALUES(?,?,?) ON CONFLICT(id) DO NOTHING`)
      const insertLink = db.prepare(`INSERT INTO workspace.repository_links
        (conversation_id,repository_path,repository_file,model_directory,chat_vendor_extension_id)
        VALUES(?,?,?,?,?) ON CONFLICT(conversation_id) DO NOTHING`)
      const insertReceipt = db.prepare(`INSERT INTO legacy_migration_receipts(id,source_path)
        VALUES (?,?) ON CONFLICT(id) DO NOTHING`)
      for (const record of alreadyIndexed) insertReceipt.run(record.id, record.source)
      for (const record of newlyCopied) {
        const repositoryFile = join(workspaceRoot, record.id, "repo.json")
        const modelDirectory = join(workspaceRoot, record.id)
        const vendor = record.document.chat_vendor?.extension_id ?? null
        insertCatalog.run(record.id, record.title, record.databaseFile)
        insertLink.run(record.id, resolve(record.document.repository.path), repositoryFile,
          modelDirectory, vendor)
        const existing = lookupCatalog.get(record.id)
        const link = lookupLink.get(record.id)
        assert(existing?.database_file === record.databaseFile,
          `catalog conflict for conversation ${record.id}`)
        assert(link?.repository_path === resolve(record.document.repository.path)
          && link.repository_file === repositoryFile && link.model_directory === modelDirectory
          && link.chat_vendor_extension_id === vendor,
          `workspace link conflict for conversation ${record.id}`)
        insertReceipt.run(record.id, record.source)
      }
      db.exec("COMMIT")
    } catch (cause) { try { db.exec("ROLLBACK") } catch {} throw cause }
    finally { db.close() }
  } finally { await lock.close(); await rm(lockPath, { force: true }) }
  return result
}

function usage() {
  throw Error("Usage: node split_conversations.mjs --legacy-root PATH --conversations-root PATH --workspace-root PATH [--catalog-db PATH] [--links-db PATH] [--apply]")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const settings = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (key === "--apply") { settings.apply = true; continue }
    const field = { "--legacy-root": "legacyRoot", "--conversations-root": "conversationRoot",
      "--workspace-root": "workspaceRoot", "--catalog-db": "catalogDbFile",
      "--links-db": "linksDbFile" }[key]
    if (!field || !args[i + 1]) usage()
    settings[field] = args[++i]
  }
  try {
    const result = await splitConversationStorage(settings)
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  } catch (cause) {
    process.stderr.write(String(cause.stack ?? cause) + "\n")
    process.exitCode = 1
  }
}
