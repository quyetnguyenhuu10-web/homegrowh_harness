import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createConversationStore } from "../dist/index.js"
import { readAllEvents, readTerminalStream } from "../dist/store_api.database.support_public.js"

const event = seq => ({ kind: "event", sequence: seq, timestamp_ms: seq,
  source: "sessions_v2", level: 2, type: "request_start", references: [], data: {} })
const terminal = (cursor, bytes, completed = false) => ({
  stream_id: "stream-1", cursor, terminal_id: "term-batch",
  command_id: 1, bytes_base64: Buffer.from(bytes).toString("base64"), completed,
})

test("Session chunks are RAM-only until ONE SQLite transaction commits all events and PTY", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-atomic-session-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = createConversationStore(), base = { directory, file: "conversation.db", session_id: "run-1" }
  const first = { ...base, chunk_index: 0,
    deliveries: Array.from({ length: 128 }, (_, i) => ({ delivery_id: `run-1:${i}`, event: event(i + 1) })),
    terminals: [terminal(1, "one")] }
  const second = { ...base, chunk_index: 1,
    deliveries: Array.from({ length: 72 }, (_, i) => ({ delivery_id: `run-1:${i + 128}`, event: event(i + 129) })),
    terminals: [terminal(2, "", true)] }
  assert.equal((await store.invoke("stage_session_delivery_chunk", first)).error, null)
  assert.equal((await store.invoke("stage_session_delivery_chunk", first)).error, null, "retry same chunk is idempotent")
  assert.equal((await store.invoke("stage_session_delivery_chunk", second)).error, null)
  assert.equal((await readAllEvents(directory, "conversation.db")).length, 0, "no DB event written while staging")
  assert.deepEqual(await readTerminalStream(directory, "conversation.db", "term-batch", 1),
    { ansiBase64: "", completed: false })
  const committed = await store.invoke("commit_session_delivery", base)
  assert.equal(committed.error, null)
  assert.deepEqual(committed.value, { events: 200, terminals: 2 })
  assert.deepEqual((await store.invoke("commit_session_delivery", base)).value, committed.value)
  assert.equal((await readAllEvents(directory, "conversation.db")).length, 200)
  assert.deepEqual(await readTerminalStream(directory, "conversation.db", "term-batch", 1),
    { ansiBase64: Buffer.from("one").toString("base64"), completed: true })
})

test("a native-proven live prefix is real, idempotent SQLite; EOF replays it without duplicating events", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-active-sqlite-prefix-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = createConversationStore()
  const base = { directory, file: "conversation.db" }
  const first = { delivery_id: "live:1", event: event(1) }
  const prefix = { ...base, deliveries: [first] }
  assert.deepEqual((await store.invoke("append_session_delivery_prefix", prefix)).value,
    { events: 1, terminals: 0 })
  assert.equal((await readAllEvents(directory, base.file)).length, 1,
    "Active committed prefixes must already be in real canonical SQLite")
  assert.deepEqual((await store.invoke("append_session_delivery_prefix", prefix)).value,
    { events: 0, terminals: 0 })
  const clash = await store.invoke("append_session_delivery_prefix", {
    ...base, deliveries: [{ delivery_id: first.delivery_id, event: event(123) }],
  })
  assert.equal(clash.error?.type, "state_error",
    "A delivery identity may never be reused with different event bytes")
  assert.deepEqual((await readAllEvents(directory, base.file)).map(item => item.sequence), [1n])

  const eof = { ...base, session_id: "native-run", chunk_index: 0,
    deliveries: [first, { delivery_id: "live:2", event: event(2) }], terminals: [] }
  assert.equal((await store.invoke("stage_session_delivery_chunk", eof)).error, null)
  assert.deepEqual((await store.invoke("commit_session_delivery", eof)).value,
    { events: 1, terminals: 0 })
  assert.deepEqual((await readAllEvents(directory, base.file)).map(item => item.sequence),
    [1n, 2n])
})

test("invalid mid-Session terminal cursor rolls back ALL staged events; a later Session still commits", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-atomic-session-fail-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = createConversationStore(), base = { directory, file: "conversation.db" }
  assert.equal((await store.invoke("stage_session_delivery_chunk", {
    ...base, session_id: "broken", chunk_index: 0,
    deliveries: [{ delivery_id: "broken:1", event: event(1) }],
    terminals: [terminal(3, "", true)],
  })).error, null)
  const failed = await store.invoke("commit_session_delivery", { ...base, session_id: "broken" })
  assert.equal(failed.error.type, "state_error")
  assert.deepEqual(await readAllEvents(directory, "conversation.db"), [], "event and PTY must roll back together")
  assert.equal((await store.invoke("stage_session_delivery_chunk", {
    ...base, session_id: "later", chunk_index: 0,
    deliveries: [{ delivery_id: "later:1", event: event(2) }], terminals: [],
  })).error, null)
  const later = await store.invoke("commit_session_delivery", { ...base, session_id: "later" })
  assert.equal(later.error, null, "failed earlier Session must not poison the worker queue")
  assert.equal((await readAllEvents(directory, "conversation.db")).length, 1)
})

test("recoverable SQLite commit failure migrates and replays the COMPLETE Session atomically", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-atomic-session-migrate-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = createConversationStore(), base = { directory, file: "conversation.db" }
  await writeFile(join(directory, "repo.json"), JSON.stringify({
    conversation_id: "migration-test", database_file: base.file, repository: { path: directory },
  }))
  assert.equal((await store.invoke("append", { ...base, event: event(1) })).error, null)
  assert.equal((await store.invoke("stage_session_delivery_chunk", {
    ...base, session_id: "migrate-session", chunk_index: 0,
    deliveries: [{ delivery_id: "migrate:1", event: event(2) }],
    terminals: [terminal(1, "hello")],
  })).error, null)
  assert.equal((await store.invoke("stage_session_delivery_chunk", {
    ...base, session_id: "migrate-session", chunk_index: 1,
    deliveries: [{ delivery_id: "migrate:2", event: event(3) }],
    terminals: [terminal(2, "", true)],
  })).error, null)
  const original = DatabaseSync.prototype.exec
  let injected = 0
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE" && injected === 0) {
      injected++
      throw Object.assign(new Error("recoverable write failure"), { code: "SQLITE_IOERR_WRITE" })
    }
    return original.call(this, sql)
  }
  let committed
  try { committed = await store.invoke("commit_session_delivery", { ...base, session_id: "migrate-session" }) }
  finally { DatabaseSync.prototype.exec = original }
  assert.equal(injected, 1)
  assert.equal(committed.error, null, JSON.stringify(committed.error))
  assert.deepEqual(committed.value, { events: 2, terminals: 2 })
  const pointer = JSON.parse(await readFile(join(directory, "database_owner.json"), "utf8"))
  assert.match(pointer.database_file, /^conversation\.failover-/)
  const saved = await store.invoke("read_all", base)
  assert.equal(saved.error, null)
  assert.deepEqual(saved.value.map(e => e.sequence), [1n, 2n, 3n])
  const savedTerminal = await store.invoke("read_terminal_stream", { ...base,
    terminal_id: "term-batch", command_id: 1 })
  assert.equal(savedTerminal.error, null)
  assert.deepEqual(savedTerminal.value, {
    ansiBase64: Buffer.from("hello").toString("base64"), completed: true,
  })
})
