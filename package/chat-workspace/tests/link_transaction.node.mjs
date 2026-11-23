import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deleteIndexedConversationPair } from "../src/backend/link_transaction.public.ts"

test("one rollback-journal transaction removes root and workspace ownership together", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-paired-delete-"))
  const catalogFile = join(root, "catalog.sqlite")
  const workspaceFile = join(root, "workspace.sqlite")
  const catalog = new DatabaseSync(catalogFile)
  const workspace = new DatabaseSync(workspaceFile)
  try {
    catalog.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY,title TEXT,database_file TEXT)")
    workspace.exec("CREATE TABLE repository_links(conversation_id TEXT PRIMARY KEY,repository_path TEXT)")
    catalog.prepare("INSERT INTO conversations VALUES(?,?,?)").run("conv-1", "Title", "conversation.db")
    workspace.prepare("INSERT INTO repository_links VALUES(?,?)").run("conv-1", "/repo")
    await assert.rejects(deleteIndexedConversationPair(catalogFile, workspaceFile, "missing"), /missing one ownership record/)
    assert.ok(catalog.prepare("SELECT id FROM conversations WHERE id=?").get("conv-1"))
    assert.ok(workspace.prepare("SELECT conversation_id FROM repository_links WHERE conversation_id=?").get("conv-1"))
    await deleteIndexedConversationPair(catalogFile, workspaceFile, "conv-1")
    assert.equal(catalog.prepare("SELECT COUNT(*) AS count FROM conversations").get().count, 0)
    assert.equal(workspace.prepare("SELECT COUNT(*) AS count FROM repository_links").get().count, 0)
  } finally { catalog.close(); workspace.close(); await rm(root, { recursive: true, force: true }) }
})
