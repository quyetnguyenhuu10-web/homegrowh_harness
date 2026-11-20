import { normalize_error } from "../../../../error_contract/error.mjs"
import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { listConversations } from "../dist/conversation_list.public.js"

const roots = []

function writeEvents(root, repo, conversation, events) {
  const db = new DatabaseSync(join(root, repo, conversation, "conversation.db"))
  try {
    db.exec("CREATE TABLE events (row_position INTEGER PRIMARY KEY, type TEXT NOT NULL, data_json TEXT NOT NULL)")
    const insert = db.prepare("INSERT INTO events (row_position, type, data_json) VALUES (?, ?, ?)")
    events.forEach(({ type, data }, index) => insert.run(index + 1, type, JSON.stringify(data)))
  } finally {
    db.close()
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true })
})

test("lists repository conversations and the first user message without creating missing DBs", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-conversation-list-"))
  roots.push(root)
  for (const [repo, conversation] of [
    ["z-repo", "id-b"], ["z-repo", "id-a"], ["a-repo", "id-c"],
  ]) {
    const directory = join(root, repo, conversation)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "repo.json"), JSON.stringify({ conversation_id: conversation }))
  }
  await mkdir(join(root, "empty-repo", "not-a-conversation"), { recursive: true })
  await writeFile(join(root, "not-a-repo"), "file")
  writeEvents(root, "z-repo", "id-b", [
    { type: "tool_result", data: { content: "not a user" } },
    { type: "user_message", data: { content: "First question", model_id: "model-a" } },
    { type: "user_message", data: { content: "Second question", model_id: "model-a" } },
  ])
  writeEvents(root, "a-repo", "id-c", [
    { type: "user_message", data: { content: "", model_id: "model-a" } },
  ])

  const result = await listConversations(root, normalize_error)
  assert.deepEqual(result.map(item => ({
    ...item, first_user_messages: { ...item.first_user_messages },
  })), [
    { repo: "a-repo", conversation_ids: ["id-c"], first_user_messages: { "id-c": "" } },
    { repo: "z-repo", conversation_ids: ["id-a", "id-b"], first_user_messages: {
      "id-a": null, "id-b": "First question",
    } },
  ])
  const entries = await import("node:fs/promises")
  assert.deepEqual((await entries.readdir(join(root, "z-repo", "id-a"))).sort(), ["repo.json"])
})

test("empty root returns no conversations", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-conversation-list-"))
  roots.push(root)
  assert.deepEqual(await listConversations(root, normalize_error), [])
})

test("first user message follows an arbitrary active database filename", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-conversation-list-"))
  roots.push(root)
  const dir = join(root, "repo", "id")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "repo.json"), JSON.stringify({ conversation_id: "id", database_file: "custom.sqlite3" }))
  writeEvents(root, "repo", "id", [{ type: "user_message", data: { content: "obsolete" } }])
  const oldDb = join(dir, "conversation.db")
  const { rename } = await import("node:fs/promises")
  await rename(oldDb, join(dir, "custom.sqlite3"))
  assert.equal((await listConversations(root, normalize_error))[0].first_user_messages.id, "obsolete")
  writeEvents(root, "repo", "id", [{ type: "user_message", data: { content: "new" } }])
  await writeFile(join(dir, "database_owner.json"), JSON.stringify({ database_file: "conversation.db" }))
  assert.equal((await listConversations(root, normalize_error))[0].first_user_messages.id, "new")
})

test("invalid root and missing filesystem path preserve the error contract", async () => {
  await assert.rejects(listConversations(" ", normalize_error), {
    source: "desktop_conversation_list", operation: "list_conversations",
    type: "validation_error", causes: [],
  })
  await assert.rejects(listConversations(join(tmpdir(), "hh-missing-" + randomUUID()), normalize_error), {
    source: "desktop_conversation_list", operation: "list_conversations",
    type: "system_error", causes: [],
  })
})

test("malformed first user message returns an attributable error", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-conversation-list-"))
  roots.push(root)
  const directory = join(root, "repo", "id")
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "repo.json"), "{}")
  writeEvents(root, "repo", "id", [{ type: "user_message", data: { content: 123 } }])
  await assert.rejects(listConversations(root, normalize_error), {
    source: "desktop_conversation_list", operation: "list_conversations",
    type: "exception", message: "First user message has invalid content",
  })
})
