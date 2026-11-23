import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { createCatalog } from "../src/backend/catalog.js"
import { readConfig } from "../src/backend/config.js"
import { error, object } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"

const flatCatalog = () => createCatalog({ error, normalizeError: normalize_error })
const { readFlatCatalog, createFlatConversation, renameFlatConversation, removeFlatConversation,
  stageFlatDelete, prepareFlatDelete, recoverFlatDeletes } = flatCatalog()
const root = fileURLToPath(new URL("../..", import.meta.url))
const temporary: string[] = []

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "hh-catalog-"))
  temporary.push(directory)
  const workspace = join(directory, "workspace")
  await mkdir(workspace, { recursive: true })
  const storage = join(directory, "storage")
  return { workspace, storage }
}

afterEach(async () => {
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true })
})

test("flat SQLite catalog creates one ID directory without repository ownership", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const first = await createFlatConversation(storage, catalog, "flat-one")
  const second = await createFlatConversation(storage, catalog)
  assert.equal(first.directory, join(storage, "flat-one"))
  assert.equal(first.databaseFile, "conversation.db")
  assert.match(second.id, /^[a-f0-9-]{36}$/)
  assert.equal(existsSync(join(first.directory, "repo.json")), false)
  assert.equal(existsSync(join(first.directory, "conversation.db")), false)
  assert.deepEqual((await readFlatCatalog(storage, catalog)).map(owner => owner.id), [first.id, second.id])
  const db = new DatabaseSync(catalog)
  try {
    assert.deepEqual(db.prepare("SELECT id FROM conversations ORDER BY rowid").all().map(row => row.id),
      [first.id, second.id])
  } finally { db.close() }
})

test("flat SQLite catalog renames without touching conversation history and deletes one owner", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const first = await createFlatConversation(storage, catalog, "history-one")
  const other = await createFlatConversation(storage, catalog, "history-two")
  const contents = "untouched conversation history"
  await writeFile(join(first.directory, first.databaseFile), contents)
  assert.equal(await renameFlatConversation(catalog, first, "  Đổi tên  "), "Đổi tên")
  assert.equal(await readFile(join(first.directory, first.databaseFile), "utf8"), contents)
  assert.equal((await readFlatCatalog(storage, catalog))[0]?.title, "Đổi tên")
  await removeFlatConversation(storage, catalog, first)
  assert.equal(existsSync(first.directory), false)
  assert.equal(existsSync(other.directory), true)
  assert.deepEqual((await readFlatCatalog(storage, catalog)).map(owner => owner.id), [other.id])
})

test("flat catalog accepts migrated SQLite index without repository metadata", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  await readFlatCatalog(storage, catalog)
  const legacy = join(storage, "migrated-chat")
  await mkdir(legacy)
  await writeFile(join(legacy, "conversation.db"), "original")
  await mkdir(join(storage, "tmp"))
  const db = new DatabaseSync(catalog)
  try {
    db.prepare("INSERT INTO conversations(id,title,database_file) VALUES (?,?,?)")
      .run("migrated-chat", "Original title", "conversation.db")
  } finally { db.close() }
  assert.deepEqual(await readFlatCatalog(storage, catalog), [{ id: "migrated-chat", directory: legacy,
    title: "Original title", databaseFile: "conversation.db" }])
})

test("flat catalog follows the conversation store's active failover database pointer", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "failover")
  await writeFile(join(owner.directory, "database_owner.json"), JSON.stringify({ database_file: "recovered.db" }))
  assert.equal((await readFlatCatalog(storage, catalog))[0]?.databaseFile, "recovered.db")
  await writeFile(join(owner.directory, "database_owner.json"), JSON.stringify({ database_file: "../escape.db" }))
  await assert.rejects(readFlatCatalog(storage, catalog), { message: "Unsafe conversation database filename" })
})

test("flat catalog rejects invalid index pointers and duplicate IDs without deleting owned data", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const first = await createFlatConversation(storage, catalog, "stable")
  await writeFile(join(first.directory, "conversation.db"), "retain")
  await assert.rejects(createFlatConversation(storage, catalog, "stable"))
  await assert.rejects(createFlatConversation(storage, catalog, "../escape"))
  assert.equal(await readFile(join(first.directory, "conversation.db"), "utf8"), "retain")
  const db = new DatabaseSync(catalog)
  try { db.prepare("UPDATE conversations SET database_file = ? WHERE id = ?").run("../escape", "stable") }
  finally { db.close() }
  await assert.rejects(readFlatCatalog(storage, catalog), { message: "Unsafe conversation database filename" })
})

test("concurrent create for one conversation ID leaves one indexed directory", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const attempts = await Promise.allSettled([
    createFlatConversation(storage, catalog, "same-id"),
    createFlatConversation(storage, catalog, "same-id"),
  ])
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1)
  assert.equal(attempts.filter(result => result.status === "rejected").length, 1)
  assert.deepEqual((await readFlatCatalog(storage, catalog)).map(owner => owner.id), ["same-id"])
})

test("backend.toml supplies only independent root catalog paths", async () => {
  const { storage } = await fixture()
  await mkdir(storage)
  const configPath = join(storage, "backend.toml")
  const conversationRoot = join(storage, "conversations")
  const catalog = join(conversationRoot, "root-catalog.sqlite")
  await writeFile(configPath, `[storage]\nconversation_root = ${JSON.stringify(conversationRoot.replaceAll("\\", "/"))}\ncatalog_db = ${JSON.stringify(catalog.replaceAll("\\", "/"))}\n`)
  const config = await readConfig({ root, backendConfigPath: configPath }, { error, object })
  assert.equal(config.databaseRoot, conversationRoot)
  assert.equal(config.catalogDbPath, catalog)
  assert.equal(config.backendConfigPath, configPath)
  assert.equal("legacyDatabaseRoot" in config, false)
  const overridden = await readConfig({ root, databaseRoot: storage }, { error, object })
  assert.equal(overridden.catalogDbPath, join(storage, "catalog.sqlite"))
})

test("stageFlatDelete only renames the root directory and allows rollback", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "reversible")
  await writeFile(join(owner.directory, "conversation.db"), "retained data")
  const stage = await stageFlatDelete(storage, catalog, owner)
  assert.equal(existsSync(owner.directory), false)
  assert.equal(await readFile(join(stage.stagedPath, "conversation.db"), "utf8"), "retained data")
  const db = new DatabaseSync(catalog)
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM conversations WHERE id=?").get(owner.id)?.n, 1) }
  finally { db.close() }
  await assert.rejects(stage.finalize(), { message: "Root index still owns staged conversation" })
  await assert.rejects(stageFlatDelete(storage, catalog, owner), {
    message: "Conversation deletion is already staged",
  })
  await stage.rollback()
  await stage.rollback()
  assert.equal(existsSync(stage.stagedPath), false)
  assert.equal(await readFile(join(owner.directory, "conversation.db"), "utf8"), "retained data")
})

test("staged root deletion waits for external SQLite commit before finalize", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "commit-two-indices")
  const stage = await prepareFlatDelete(storage, catalog, owner)
  const db = new DatabaseSync(catalog)
  try { assert.equal(db.prepare("DELETE FROM conversations WHERE id=?").run(owner.id).changes, 1) }
  finally { db.close() }
  await assert.rejects(stage.rollback(), { message: "Cannot restore a committed deletion" })
  await stage.finalize()
  await stage.finalize()
  assert.equal(existsSync(stage.stagedPath), false)
  assert.equal(existsSync(owner.directory), false)
  assert.deepEqual(await readFlatCatalog(storage, catalog), [])
})

test("startup recovers uncommitted stage by restoring indexed folder", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "uncommitted")
  await writeFile(join(owner.directory, "conversation.db"), "history remains")
  const stage = await stageFlatDelete(storage, catalog, owner)
  const afterRestart = flatCatalog()
  assert.equal((await afterRestart.readFlatCatalog(storage, catalog))[0]?.id, owner.id)
  assert.equal(existsSync(stage.stagedPath), false)
  assert.equal(await readFile(join(owner.directory, "conversation.db"), "utf8"), "history remains")
})

test("startup purges committed unindexed staged folder", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "committed")
  const stage = await stageFlatDelete(storage, catalog, owner)
  const db = new DatabaseSync(catalog)
  try { db.prepare("DELETE FROM conversations WHERE id=?").run(owner.id) }
  finally { db.close() }
  const afterRestart = flatCatalog()
  await afterRestart.recoverFlatDeletes(storage, catalog)
  assert.equal(existsSync(stage.stagedPath), false)
  assert.deepEqual(await afterRestart.readFlatCatalog(storage, catalog), [])
})

test("startup recovery refuses overlapping staged and live directories", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "collision")
  const stage = await stageFlatDelete(storage, catalog, owner)
  await mkdir(owner.directory)
  await assert.rejects(flatCatalog().readFlatCatalog(storage, catalog), {
    message: "Both live and staged conversation directories exist",
  })
  assert.equal(existsSync(stage.stagedPath), true)
  assert.equal(existsSync(owner.directory), true)
  await rm(owner.directory, { recursive: true })
  await stage.rollback()
})

test("startup recovery rejects malformed tombstone without deleting it", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  await readFlatCatalog(storage, catalog)
  const invalid = join(storage, ".flat-delete-invalid")
  await mkdir(invalid)
  await assert.rejects(flatCatalog().recoverFlatDeletes(storage, catalog), {
    message: "Invalid staged conversation directory name",
  })
  assert.equal(existsSync(invalid), true)
})

test("missing root SQLite index never causes recovery to delete staged history", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "index-lost")
  const stage = await stageFlatDelete(storage, catalog, owner)
  await rm(catalog)
  await assert.rejects(flatCatalog().readFlatCatalog(storage, catalog), {
    message: "Cannot recover staged data without the original SQLite index",
  })
  assert.equal(existsSync(stage.stagedPath), true)
})

test("catalog index lock rejects staged deletion and keeps owner intact", async () => {
  const { storage } = await fixture()
  const catalog = join(storage, "catalog.sqlite")
  const owner = await createFlatConversation(storage, catalog, "busy-index")
  const db = new DatabaseSync(catalog)
  db.exec("BEGIN EXCLUSIVE")
  try {
    await assert.rejects(stageFlatDelete(storage, catalog, owner))
    assert.equal(existsSync(owner.directory), true)
  } finally { db.exec("ROLLBACK"); db.close() }
  assert.deepEqual((await readFlatCatalog(storage, catalog)).map(item => item.id), [owner.id])
})

