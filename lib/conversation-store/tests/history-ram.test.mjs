import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createConversationStore, normalizeRuntimeEvent,
  projectHistoryFromCanonicalEvents, projectHistoryFromRuntimeEvents } from "../dist/index.js"

const user = (id, content) => ({ kind: "event", sequence: id, timestamp_ms: id,
  source: "host_desktop", level: 2, type: "user_message",
  references: [{ type: "conversation_id", value: "owner-1" }],
  data: { content, input_id: `input-${id}`, model_id: "test", provider: "openai" },
})

test("model history from RAM matches the eventual normalized SQLite history", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-ram-history-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const db = createConversationStore(), location = { directory, file: "conversation.db" }
  const first = user(1, "first Send"), second = user(2, "second Send")
  const seeded = await db.invoke("append_batch", { ...location, events: [first] })
  assert.equal(seeded.error, null)
  const cold = await db.invoke("read_all", location)
  assert.equal(cold.error, null)
  const warm = projectHistoryFromRuntimeEvents([...cold.value, second])
  assert.equal(warm.messages.some(m => m.role === "user" && m.content === "second Send"), true,
    "the next Send sees the previous buffered event before the DB commits")
  const committed = await db.invoke("append_batch", { ...location, events: [second] })
  assert.equal(committed.error, null)
  const persisted = await db.invoke("read_normalized_history_all", location)
  assert.equal(persisted.error, null)
  assert.deepEqual(warm, persisted.value)
})

test("cold history reads the persisted normalized_json column, not reprojected raw data", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-normalized-column-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const db = createConversationStore(), location = { directory, file: "conversation.db" }
  assert.equal((await db.invoke("append_batch", {
    ...location, events: [user(1, "original raw text")],
  })).error, null)
  const file = new DatabaseSync(join(directory, location.file))
  const original = JSON.parse(file.prepare("SELECT normalized_json FROM events").get().normalized_json)
  file.prepare("UPDATE events SET normalized_json = ?")
    .run(JSON.stringify({ ...original, content: "stored canonical",
      message: { role: "user", content: "stored canonical" } }))
  file.close()
  const stored = await db.invoke("read_canonical_events", location)
  assert.equal(stored.error, null)
  assert.equal(stored.value.events[0].data.content, "original raw text")
  assert.equal(stored.value.fragments[0].message.content, "stored canonical")
  const restored = projectHistoryFromCanonicalEvents(stored.value.events, stored.value.fragments)
  assert.deepEqual(restored.messages, [{ role: "user", content: "stored canonical" }])
  const live = user(2, "newly completed Session")
  assert.deepEqual(projectHistoryFromCanonicalEvents(
    [...stored.value.events, live], [...stored.value.fragments, normalizeRuntimeEvent(live)],
  ).messages.map(item => item.content), ["stored canonical", "newly completed Session"])
})

test("empty native response output cannot invalidate a stored Session content snapshot", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-empty-native-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const db = createConversationStore(), location = { directory, file: "conversation.db" }
  const refs = [{ type: "stream_id", value: "provider-1" }]
  const rows = [
    user(1, "hello"),
    { kind: "event", sequence: 2, timestamp_ms: 2, source: "provider",
      level: 2, type: "content_snapshot", references: refs,
      data: { phase: "request", content: "authoritative Session content" } },
    { kind: "event", sequence: 3, timestamp_ms: 3, source: "provider",
      level: 2, type: "data", references: refs,
      data: { phase: "request", raw: JSON.stringify({
        type: "response.completed", response: { status: "completed", output: [] },
      }) } },
  ]
  assert.equal((await db.invoke("append_batch", { ...location, events: rows })).error, null)
  const stored = await db.invoke("read_canonical_events", location)
  assert.equal(stored.error, null)
  assert.equal(stored.value.fragments[1].message.content, "authoritative Session content")
  const restored = projectHistoryFromCanonicalEvents(stored.value.events, stored.value.fragments)
  assert.deepEqual(restored.messages, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "authoritative Session content" },
  ])
  const persisted = await db.invoke("read_normalized_history_all", location)
  assert.deepEqual(persisted.value, restored)
})
