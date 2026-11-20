import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, mkdir, readFile, rm, readdir, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createToolEventDispatcher } from "../dist/dispatcher.public.js"
import { createConversationStore } from "../../../../../lib/conversation-store/dist/index.js"

const document = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const event = sequence => ({ kind: "event", sequence, timestamp_ms: sequence,
  source: "sessions_v2", level: 2, type: "request_start", references: [], data: {} })

test("4097 live events make ZERO DB calls until native Session EOF, then commit atomically", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore(), writes = []
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { invoke(name, input) { writes.push(name); return store.invoke(name, input) } },
  })
  t.after(() => dispatcher.dispose())
  const buffer = dispatcher.sessionBuffer("a", "run-4097")
  for (let sequence = 1; sequence <= 4097; sequence += 1)
    buffer.push(event(sequence))
  assert.equal(buffer.pending(), 4097, "native RAM is not cut at the old 4096 DB backlog")
  assert.deepEqual(writes, [], "model/renderer stream never contacts SQLite")
  dispatcher.sessionFinished("a", "run-4097")
  await dispatcher.flush("a")
  const persisted = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(persisted.error, null)
  assert.equal(persisted.value.length, 4097)
  assert.equal(buffer.pending(), 0)
  assert.equal(writes.filter(name => name === "stage_session_delivery_chunk").length >= 33, true)
  assert.equal(writes.filter(name => name === "commit_session_delivery").length >= 1, true)
  assert.equal(writes.includes("append_delivery"), false)
})

test("active Session writes native-proven prefixes into REAL SQLite batches without sealing or losing a later failed user", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-active-batch-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore()
  const operations = []
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { invoke(name, input) { operations.push(name); return store.invoke(name, input) } },
    autoDispatch: false,
  })
  t.after(() => dispatcher.dispose())
  const buffer = dispatcher.sessionBuffer("live", "send-running")
  const user = (sequence, id) => ({ ...event(sequence), source: "host_desktop",
    type: "user_message", data: { input_id: id, content: id, model_id: "model", provider: "test" } })
  buffer.push(user(1, "one"), event(2))
  await dispatcher.flushActive("live", "send-running")
  assert.equal(operations.includes("append_session_delivery_prefix"), false,
    "An unproven user may never be committed as an accepted input")
  const proof = { ...event(3), type: "model_response_started", data: { turn_id: "1" } }
  buffer.push(proof)
  // Native Session is still live: the writer commits an immutable prefix
  // in SQLite and retains RAM ownership of the same original event queue.
  await dispatcher.flushActive("live", "send-running")
  const before = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(before.error, null)
  assert.deepEqual(before.value.map(item => item.sequence), [1n, 2n, 3n])
  assert.equal(buffer.pending(), 3, "Active Session queue has not been ACKed or sealed")
  assert.equal(operations.filter(name => name === "append_session_delivery_prefix").length, 1)

  buffer.push(user(4, "two"), event(5))
  await dispatcher.flushActive("live", "send-running")
  const frozen = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(frozen.error, null)
  assert.equal(frozen.value.length, 3, "A subsequent unproven user freezes DB handoff")
  assert.equal(buffer.markFailedUserMessage("two"), true,
    "The active prefix must not prohibit correcting a later unaccepted user")
  dispatcher.sessionFinished("live", "send-running", false)
  await dispatcher.flush("live")
  const final = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(final.error, null)
  assert.deepEqual(final.value.map(item => item.sequence), [1n, 2n, 3n, 4n, 5n])
  assert.equal(final.value[3].data.user_message_failed, true)
  assert.equal(buffer.pending(), 0, "Only final EOF commits ACK the entire Session queue")
})

test("active Session proves one 128-event SQLite prefix while preserving live projection during a blocked DB write", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-live-sqlite-not-blocking-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore()
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let prefixReached
  const entering = new Promise(resolve => { prefixReached = resolve })
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    autoDispatch: false,
    database: { async invoke(name, input) {
      if (name === "append_session_delivery_prefix") { prefixReached(); await blocked }
      return store.invoke(name, input)
    } },
  })
  t.after(() => dispatcher.dispose())
  const buffer = dispatcher.sessionBuffer("owner", "send")
  buffer.push({ ...event(1), source: "host_desktop", type: "user_message",
    data: { input_id: "input", content: "input", model_id: "model", provider: "test" } },
  { ...event(2), type: "model_response_started", data: {} })
  for (let i = 3; i <= 130; i++) buffer.push(event(i))
  const pending = dispatcher.flushActive("owner", "send")
  await entering
  // The model/provider callback never awaits the SQLite owner.
  assert.equal(buffer.push(event(131)), 131)
  release()
  await pending
  assert.equal(buffer.pending(), 131)
  const stored = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(stored.error, null)
  assert.deepEqual(stored.value.map(item => item.sequence),
    Array.from({ length: 131 }, (_, i) => BigInt(i + 1)))
  dispatcher.sessionFinished("owner", "send", false)
  await dispatcher.flush("owner")
  const final = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(final.error, null)
  assert.equal(final.value.length, 131)
})

test("scheduled active prefix automatically retries one SQLite failure without waiting for EOF", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-live-prefix-retry-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore()
  let fail = true
  let attempts = 0
  const failures = []
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { invoke(name, input) {
      if (name === "append_session_delivery_prefix") {
        attempts++
        if (fail) {
          fail = false
          return Promise.resolve({ value: null, error: { source: "database",
            operation: name, type: "io_error", message: "one temporary failure",
            data: [], causes: [] } })
        }
      }
      return store.invoke(name, input)
    } },
    onPersistence: (_owner, _pending, issue) => { if (issue) failures.push(issue) },
  })
  t.after(() => dispatcher.dispose())
  const buffer = dispatcher.sessionBuffer("owner", "session-active")
  buffer.push({ ...event(1), source: "host_desktop", type: "user_message",
    data: { input_id: "one", content: "one", model_id: "model", provider: "test" } },
  { ...event(2), type: "model_response_started", data: {} })
  for (let i = 0; i < 120; i++) buffer.push(event(i + 3))
  const deadline = Date.now() + 7000
  let persisted = []
  while (Date.now() < deadline) {
    const reply = await store.invoke("read_all", { directory: root, file: "conversation.db" })
    if (reply.error === null) persisted = reply.value
    if (persisted.length === 122) break
    await new Promise(resolve => setTimeout(resolve, 45))
  }
  assert.equal(attempts >= 2, true, "Failed live batch retried autonomously")
  assert.equal(failures.length, 1)
  assert.equal(persisted.length, 122, "SQLite received prefix while native Session remains active")
  assert.equal(buffer.pending(), 122, "Original native queue is neither sealed nor ACKed")
  dispatcher.sessionFinished("owner", "session-active", false)
  await dispatcher.flush("owner")
  const done = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(done.error, null)
  assert.equal(done.value.length, 122, "EOF replay never duplicates a live persisted batch")
})

test("failed Session commit keeps RAM receipts and does not poison later Session", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-fail-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore()
  let rejectFirst = true
  const failure = { source: "database", operation: "commit_session_delivery", type: "state_error",
    message: "injected", data: [], causes: [] }
  let observedFailure
  const failed = new Promise(resolve => { observedFailure = resolve })
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { async invoke(name, input) {
      if (name === "commit_session_delivery" && rejectFirst) {
        rejectFirst = false
        return { value: null, error: failure }
      }
      return store.invoke(name, input)
    } },
    onPersistence: (_owner, _pending, error) => { if (error) observedFailure(error) },
  })
  t.after(() => dispatcher.dispose())
  const one = dispatcher.sessionBuffer("a", "session-one")
  one.push(event(1), event(2))
  dispatcher.sessionFinished("a", "session-one")
  assert.equal(await failed, failure)
  assert.equal(one.pending(), 2, "failed transaction cannot ACK Session RAM")
  const two = dispatcher.sessionBuffer("a", "session-two")
  two.push(event(3))
  dispatcher.sessionFinished("a", "session-two")
  await dispatcher.flush("a")
  const persisted = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(persisted.error, null)
  assert.deepEqual(persisted.value.map(row => row.sequence), [1n, 2n, 3n])
  assert.equal(one.pending(), 0)
  assert.equal(two.pending(), 0)
})

test("provider SSE fragments reach live handling but do not enter the durable Session backlog", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-delta-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: createConversationStore(),
  })
  t.after(() => dispatcher.dispose())
  const q = dispatcher.sessionBuffer("a", "delta-session")
  for (let i = 1; i <= 500; i++)
    q.push({ ...event(i), source: "provider", type: "data", data: {
      phase: "request", raw: '{"choices":[{"delta":{"content":"x"}}]}',
    }, references: [{ type: "stream_id", value: "stream-1" }] })
  assert.equal(q.pending(), 0, "cumulative provider snapshots are the durable source")
  q.push({ ...event(501), source: "provider", type: "data", data: {
    phase: "request", raw: JSON.stringify({ type: "response.completed", response: {
      status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }],
    } }),
  }, references: [{ type: "stream_id", value: "stream-1" }] })
  assert.equal(q.pending(), 1, "native Responses completed event is canonical and must remain durable")
})

test("native EOF fsyncs a replayable journal before handing RAM off, even if SQLite never responds", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-journal-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore()
  let finishCommit
  const blocked = new Promise(resolve => { finishCommit = resolve })
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { async invoke(name, input) {
      if (name === "commit_session_delivery") await blocked
      return store.invoke(name, input)
    } },
  })
  t.after(() => dispatcher.dispose())
  const queue = dispatcher.sessionBuffer("a", "native-eof")
  queue.push(event(1), event(2))
  try {
    await dispatcher.checkpointSession("a", "native-eof")
    assert.equal(queue.pending(), 2, "DB has not acknowledged the Session")
    assert.equal((await readdir(join(root, ".pending-session-commits")))
      .filter(name => name.endsWith(".session")).length, 1,
      "durable journal must exist while the database is blocked")
  } finally { finishCommit() }
  await dispatcher.flush("a")
  assert.equal(queue.pending(), 0, "only a real commit can ACK the RAM event queue")
  assert.deepEqual((await readdir(join(root, ".pending-session-commits")))
    .filter(name => name.endsWith(".session")), [])
  const rows = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.deepEqual(rows.value.map(item => item.sequence), [1n, 2n])
})

test("a crashed/closed writer leaves its journal; a fresh Desktop process replays complete Sessions in order", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-recover-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const refusal = { source: "database", operation: "commit_session_delivery", type: "system_error",
    message: "injected failure after native EOF", data: [], causes: [] }
  let rejected
  const failed = new Promise(resolve => { rejected = resolve })
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { async invoke(name, input) {
      if (name === "commit_session_delivery") return { value: null, error: refusal }
      return createConversationStore().invoke(name, input)
    } },
    onPersistence: (_, __, error) => { if (error) rejected(error) },
  })
  const queue = dispatcher.sessionBuffer("a", "send-1")
  queue.push(event(1), event(2))
  await dispatcher.checkpointSession("a", "send-1")
  await failed
  assert.equal(queue.pending(), 2)
  const saved = await readdir(join(root, ".pending-session-commits"))
  assert.equal(saved.filter(name => name.endsWith(".session")).length, 1)
  await dispatcher.dispose() // Simulates process exit, losing volatile worker memory

  const reopenedStore = createConversationStore()
  const reopened = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: reopenedStore,
  })
  t.after(() => reopened.dispose())
  await reopened.recover("a")
  const rows = await reopenedStore.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.equal(rows.error, null)
  assert.deepEqual(rows.value.map(item => item.sequence), [1n, 2n])
  assert.deepEqual((await readdir(join(root, ".pending-session-commits")))
    .filter(name => name.endsWith(".session")), [], "only DB ACK can delete a journal")
  await reopened.recover("a")
  const again = await reopenedStore.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.deepEqual(again.value.map(item => item.sequence), [1n, 2n], "recovery is idempotent")
})

test("recovery commits multiple pending Sessions by EOF time, not hash filename order", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-order-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const error = { source: "database", operation: "commit_session_delivery", type: "system_error",
    message: "temporary failure", data: [], causes: [] }
  const original = createConversationStore()
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { invoke(name, input) {
      return name === "commit_session_delivery" ? Promise.resolve({ value: null, error })
        : original.invoke(name, input)
    } },
  })
  const first = dispatcher.sessionBuffer("a", "first-session")
  first.push(event(1))
  await dispatcher.checkpointSession("a", "first-session")
  const second = dispatcher.sessionBuffer("a", "second-session")
  second.push(event(2))
  await dispatcher.checkpointSession("a", "second-session")
  await dispatcher.dispose()

  const freshStore = createConversationStore()
  const fresh = createToolEventDispatcher({ document, database: freshStore,
    locateConversation: () => ({ directory: root, file: "conversation.db" }) })
  t.after(() => fresh.dispose())
  await fresh.recover("a")
  const committed = await freshStore.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.deepEqual(committed.value.map(row => row.sequence), [1n, 2n])
  assert.deepEqual((await readdir(join(root, ".pending-session-commits")))
    .filter(name => name.endsWith(".session")), [])
})

test("failed SQLite commit retries automatically from its journal without another user Send", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-retry-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore()
  let attempts = 0
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { invoke(name, input) {
      if (name === "commit_session_delivery" && ++attempts === 1)
        return Promise.resolve({ value: null, error: { source: "database",
          operation: "commit_session_delivery", type: "dependency_error",
          message: "SQLite temporarily unavailable", data: [], causes: [] } })
      return store.invoke(name, input)
    } },
  })
  t.after(() => dispatcher.dispose())
  const queue = dispatcher.sessionBuffer("a", "auto-retry")
  queue.push(event(1))
  await dispatcher.checkpointSession("a", "auto-retry")
  for (let n = 0; n < 50 && queue.pending() > 0; n++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(queue.pending(), 0, "background retry must commit without waiting for a later Send")
  assert.equal(attempts, 2)
  const saved = await store.invoke("read_all", { directory: root, file: "conversation.db" })
  assert.deepEqual(saved.value.map(row => row.sequence), [1n])
})

test("recovery reports a corrupt legacy journal once, preserves bytes, and continues with good sessions", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-corrupt-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const journalDir = join(root, ".pending-session-commits")
  await mkdir(journalDir)
  const filename = createHash("sha256").update("legacy-bun").digest("hex") + ".session"
  const original = Buffer.from([0x0d, 0, 0, 0, 2, 0xff, 0xff, 0xff])
  await writeFile(join(journalDir, filename), original)
  const messages = []
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: createConversationStore(),
    onError: issue => messages.push(issue) })
  t.after(() => dispatcher.dispose())
  await dispatcher.recover("a")
  await dispatcher.recover("a")
  assert.equal(messages.filter(message => message.operation === "recover").length, 1)
  assert.deepEqual(await readFile(join(journalDir, filename)), original)
  const buffer = dispatcher.sessionBuffer("a", "healthy")
  buffer.push(event(1))
  await dispatcher.checkpointSession("a", "healthy")
  await dispatcher.flush("a")
  assert.equal(buffer.pending(), 0, "corrupt old journal cannot poison new commit lane")
})


test("deferred SQLite staging waits for caller handoff while the EOF receipt is already durable", async t => {
  const root = await mkdtemp(join(tmpdir(), "hh-eof-deferred-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createConversationStore(), calls = []
  const dispatcher = createToolEventDispatcher({ document,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { invoke(name, input) { calls.push(name); return store.invoke(name, input) } },
  })
  t.after(() => dispatcher.dispose())
  const queue = dispatcher.sessionBuffer("a", "deferred")
  queue.push(event(1), event(2))
  await dispatcher.checkpointSession("a", "deferred", { flush: false })
  assert.deepEqual(calls, [], "no staging/JSON delivery work is put ahead of terminal activity")
  assert.equal(queue.pending(), 2, "checkpoint is not a DB ACK")
  assert.equal((await readdir(join(root, ".pending-session-commits"))).filter(n => n.endsWith(".session")).length, 1)
  await dispatcher.flush("a") // even an unrelated retry cannot bypass the hold
  assert.deepEqual(calls, [])
  await dispatcher.flushSession("a", "deferred")
  assert.ok(calls.includes("commit_session_delivery"))
  assert.equal(queue.pending(), 0)
})
