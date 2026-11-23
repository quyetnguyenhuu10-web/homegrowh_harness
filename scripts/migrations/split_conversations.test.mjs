import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { splitConversationStorage } from "./split_conversations.mjs"

async function fixture(callback) {
  const root = await mkdtemp(join(tmpdir(), "hh-conversation-split-"))
  const legacyRoot = join(root, "legacy")
  const conversationRoot = join(root, "backend")
  const workspaceRoot = join(root, "workspace")
  const add = async (repo, id, extras = {}) => {
    const directory = join(legacyRoot, repo, id)
    await mkdir(join(directory, "terminal_logs"), { recursive: true })
    const data = { conversation_id: id, database_file: "conversation.db", title: `Title ${id}`,
      repository: { path: join(root, "repositories", repo), access: "internet_client",
        filesystem_access: "read_write", network_access: "internet_client" }, ...extras }
    await writeFile(join(directory, "repo.json"), JSON.stringify(data, null, 2))
    await writeFile(join(directory, "model_active.json"), JSON.stringify({ model_id: "model-1", reasoning_effort: "high" }))
    await writeFile(join(directory, "terminal_logs", "command.log"), "native terminal output\n")
    const db = new DatabaseSync(join(directory, "conversation.db"))
    try {
      db.exec("CREATE TABLE timeline (sequence INTEGER PRIMARY KEY, content TEXT NOT NULL)")
      db.prepare("INSERT INTO timeline(sequence,content) VALUES (?,?)").run(1, `original transcript ${id}`)
    } finally { db.close() }
    return directory
  }
  try { await callback({ legacyRoot, conversationRoot, workspaceRoot, add }) }
  finally { await rm(root, { recursive: true, force: true }) }
}

test("dry run does not create either index or move conversation data", async () => {
  await fixture(async ({ legacyRoot, conversationRoot, workspaceRoot, add }) => {
    await add("repo-one", "id-01")
    const plan = await splitConversationStorage({ legacyRoot, conversationRoot, workspaceRoot })
    assert.deepEqual(plan.ids, ["id-01"])
    assert.equal(plan.dryRun, true)
    await assert.rejects(stat(join(conversationRoot, "catalog.sqlite")), { code: "ENOENT" })
    await assert.rejects(stat(join(workspaceRoot, "workspace.sqlite")), { code: "ENOENT" })
  })
})

test("explicit apply initializes both empty indices without importing legacy data", async () => {
  await fixture(async ({ legacyRoot, conversationRoot, workspaceRoot }) => {
    const result = await splitConversationStorage({ legacyRoot, conversationRoot, workspaceRoot, apply: true })
    assert.equal(result.count, 0)
    assert.equal(result.dryRun, false)
    const catalog = new DatabaseSync(join(conversationRoot, "catalog.sqlite"), { readOnly: true })
    const workspace = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"), { readOnly: true })
    try {
      assert.deepEqual(catalog.prepare("SELECT id FROM conversations").all(), [])
      assert.deepEqual(catalog.prepare("SELECT id FROM legacy_migration_receipts").all(), [])
      assert.deepEqual(workspace.prepare("SELECT conversation_id FROM repository_links").all(), [])
    } finally { catalog.close(); workspace.close() }
  })
})

test("split preserves history and permissions in two isolated SQLite indices and is idempotent", async () => {
  await fixture(async ({ legacyRoot, conversationRoot, workspaceRoot, add }) => {
    const source = await add("repo-one", "id-01", { chat_vendor: { extension_id: "codex" } })
    await add("repo-two", "id-02")
    const params = { legacyRoot, conversationRoot, workspaceRoot, apply: true }
    assert.equal((await splitConversationStorage(params)).count, 2)
    const catalog = new DatabaseSync(join(conversationRoot, "catalog.sqlite"), { readOnly: true })
    const workspace = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"), { readOnly: true })
    try {
      const ids = catalog.prepare("SELECT id FROM conversations ORDER BY id").all().map(row => row.id)
      assert.deepEqual(ids, ["id-01", "id-02"])
      const link = workspace.prepare("SELECT * FROM repository_links WHERE conversation_id=?").get("id-01")
      assert.equal(link.chat_vendor_extension_id, "codex")
      assert.equal(link.repository_file, join(workspaceRoot, "id-01", "repo.json"))
      assert.equal(link.model_directory, join(workspaceRoot, "id-01"))
    } finally { catalog.close(); workspace.close() }
    assert.equal((await readFile(join(conversationRoot, "id-01", "terminal_logs", "command.log"), "utf8")), "native terminal output\n")
    const db = new DatabaseSync(join(conversationRoot, "id-01", "conversation.db"), { readOnly: true })
    try { assert.equal(db.prepare("SELECT content FROM timeline").get().content, "original transcript id-01") }
    finally { db.close() }
    assert.equal(JSON.parse(await readFile(join(workspaceRoot, "id-01", "repo.json"))).repository.access, "internet_client")
    assert.equal(JSON.parse(await readFile(join(workspaceRoot, "id-01", "model_active.json"))).model_id, "model-1")
    await assert.rejects(stat(join(conversationRoot, "id-01", "repo.json")), { code: "ENOENT" })
    assert.ok((await stat(join(source, "conversation.db"))).isFile(), "original remains available for rollback")
    // After cutover the two owners mutate their own files independently.
    // Running migration again must not compare evolving data with the old tree
    // or silently overwrite the new source of truth.
    await writeFile(join(workspaceRoot, "id-01", "model_active.json"), JSON.stringify({ model_id: "model-2" }))
    await writeFile(join(workspaceRoot, "id-01", "repo.json"), JSON.stringify({
      conversation_id: "id-01", repository: { path: join(legacyRoot, "repo-one"),
        access: "none", filesystem_access: "read_write", network_access: "none" },
      chat_vendor: { extension_id: "codex" },
    }))
    const live = new DatabaseSync(join(conversationRoot, "id-01", "conversation.db"))
    try { live.prepare("INSERT INTO timeline(sequence,content) VALUES (?,?)").run(2, "newly committed event") }
    finally { live.close() }
    assert.equal((await splitConversationStorage(params)).count, 2)
    assert.equal(JSON.parse(await readFile(join(workspaceRoot, "id-01", "model_active.json"))).model_id, "model-2")
    const after = new DatabaseSync(join(conversationRoot, "id-01", "conversation.db"), { readOnly: true })
    try { assert.equal(after.prepare("SELECT COUNT(*) AS count FROM timeline").get().count, 2) }
    finally { after.close() }
    // A user deletes the migrated conversation, while the source backup is
    // deliberately retained for disaster recovery. The old backup MUST NOT
    // reappear as a new conversation on a future application restart.
    const deletedCatalog = new DatabaseSync(join(conversationRoot, "catalog.sqlite"))
    const deletedWorkspace = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"))
    try {
      deletedCatalog.prepare("DELETE FROM conversations WHERE id=?").run("id-01")
      deletedWorkspace.prepare("DELETE FROM repository_links WHERE conversation_id=?").run("id-01")
    } finally { deletedCatalog.close(); deletedWorkspace.close() }
    await rm(join(conversationRoot, "id-01"), { recursive: true, force: true })
    await rm(join(workspaceRoot, "id-01"), { recursive: true, force: true })
    await splitConversationStorage(params)
    await assert.rejects(stat(join(conversationRoot, "id-01")), { code: "ENOENT" })
    await assert.rejects(stat(join(workspaceRoot, "id-01")), { code: "ENOENT" })
  })
})

test("duplicate legacy IDs reject before writing either database", async () => {
  await fixture(async ({ legacyRoot, conversationRoot, workspaceRoot, add }) => {
    await add("repo-one", "collision")
    await add("repo-two", "collision")
    await assert.rejects(splitConversationStorage({ legacyRoot, conversationRoot, workspaceRoot, apply: true }),
      /duplicate ID collision/)
    await assert.rejects(stat(join(conversationRoot, "catalog.sqlite")), { code: "ENOENT" })
  })
})
