import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionPersistenceDispatcher, durableSessionEvent }
  from "../internal/session_persistence/dist/dispatcher.public.mjs"
import { rootSessionJournal } from "../dist/session_commit_journal.mjs"
import { createConversationStore } from "../dist/conversation_store.test.mjs"

const event = (sequence, source = "sessions_v2", type = "request_start", data = {}) =>
  ({ kind: "event", sequence: BigInt(sequence), timestamp_ms: BigInt(sequence + 100),
    source, type, level: 2, references: [], data })
const user = (sequence, id) => event(sequence, "host_desktop", "user_message",
  { input_id: id, role: "user", content: id, model_id: "m", provider: "test" })

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "root-session-persistence-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = createConversationStore()
  const writes = []
  const options = { journal: rootSessionJournal,
    protocolRegistryPath: join(import.meta.dirname, "../../configs/model_protocol.json"),
    locateConversation: () => ({ directory, file: "conversation.db" }),
    database: { async invoke(name, input) { writes.push(name); return store.invoke(name, input) } },
    autoDispatch: false, ...overrides }
  const dispatcher = createSessionPersistenceDispatcher(options)
  t.after(() => dispatcher.dispose())
  return { directory, store, writes, options, dispatcher,
    async history() {
      const result = await store.invoke("read_all", { directory, file: "conversation.db" })
      assert.equal(result.error, null)
      return result.value
    } }
}

test("Root persists filtered canonical events after fsynced checkpoint and releases queue after SQLite commit", async t => {
  const { directory, dispatcher, history, writes } = await fixture(t)
  const buffer = dispatcher.sessionBuffer("conv", "send")
  const incremental = event(2, "provider", "data", { raw: JSON.stringify({ choices: [{ delta: { content: "x" } }] }) })
  const final = event(3, "provider", "data", { raw: JSON.stringify({ type: "response.completed" }) })
  assert.equal(durableSessionEvent(incremental), false)
  assert.equal(durableSessionEvent(final), true)
  buffer.push(user(1, "input-1"), incremental, final,
    event(4, "provider", "output_images", { image: "oversized-provider-blob" }))
  assert.equal(buffer.pending(), 2)
  assert.deepEqual(writes, [])
  await dispatcher.checkpointSession("conv", "send", { flush: false })
  assert.equal((await rootSessionJournal.read(directory, "conv")).length, 1)
  assert.deepEqual(writes, [])
  await dispatcher.flushSession("conv", "send")
  assert.deepEqual((await history()).map(row => row.sequence), [1n, 3n])
  assert.equal(buffer.pending(), 0)
  assert.deepEqual(await rootSessionJournal.read(directory, "conv"), [])
  assert.deepEqual(writes.filter(op => op === "commit_session_delivery"), ["commit_session_delivery"])
})

test("only native-proven prefixes can flush during a Send; failed subsequent user stays marked", async t => {
  const { dispatcher, history, writes } = await fixture(t)
  const buffer = dispatcher.sessionBuffer("conv", "send")
  buffer.push(user(1, "one"), event(2))
  await dispatcher.flushActive("conv", "send")
  assert.equal(writes.includes("append_session_delivery_prefix"), false)
  buffer.push(event(3, "sessions_v2", "model_response_started"))
  await dispatcher.flushActive("conv", "send")
  assert.deepEqual((await history()).map(row => row.sequence), [1n, 2n, 3n])
  buffer.push(user(4, "two"), event(5))
  await dispatcher.flushActive("conv", "send")
  assert.equal((await history()).length, 3)
  assert.equal(buffer.markFailedUserMessage("two"), true)
  await dispatcher.checkpointSession("conv", "send", { flush: false })
  await dispatcher.flushSession("conv", "send")
  const rows = await history()
  assert.deepEqual(rows.map(row => row.sequence), [1n, 2n, 3n, 4n, 5n])
  assert.equal(rows[3].data.user_message_failed, true)
  assert.equal(rows[3].data.user_message_failure_stage, "before_request")
})

test("failed SQLite commit retains original journal and next dispatcher replays it once", async t => {
  let failed = false
  const { directory, options } = await fixture(t)
  // Keep the same underlying real SQLite service, but fail the first commit
  // before forwarding it; the durable journal must remain readable.
  const store = createConversationStore()
  const db = { async invoke(name, input) {
    if (name === "commit_session_delivery" && !failed) {
      failed = true
      throw Error("simulated worker unavailable")
    }
    return store.invoke(name, input)
  } }
  const first = createSessionPersistenceDispatcher({ ...options, database: db })
  t.after(() => first.dispose())
  first.sessionBuffer("conv", "send").push(event(1), event(2))
  await first.checkpointSession("conv", "send", { flush: false })
  await assert.rejects(first.flushSession("conv", "send"), cause => {
    assert.equal(cause.message, "simulated worker unavailable")
    return true
  })
  assert.equal((await rootSessionJournal.read(directory, "conv")).length, 1)
  const restored = createSessionPersistenceDispatcher({ ...options,
    database: { invoke: (name, input) => store.invoke(name, input) } })
  t.after(() => restored.dispose())
  await restored.recover("conv")
  await restored.recover("conv")
  const rows = await store.invoke("read_all", { directory, file: "conversation.db" })
  assert.equal(rows.error, null)
  assert.deepEqual(rows.value.map(row => row.sequence), [1n, 2n])
  assert.deepEqual(await rootSessionJournal.read(directory, "conv"), [])
})

test("resident terminal completion is journaled and persisted independently of UI", async t => {
  const { directory, dispatcher, store } = await fixture(t)
  const acked = []
  await dispatcher.dispatchTerminal("conv", {
    readBatch: async () => ({ streamId: "terminal-stream", after: 0, through: 2,
      frames: [{ conversationId: "conv", terminalId: "term-1", kind: "output",
        bytesBase64: Buffer.from("abc").toString("base64") },
      { conversationId: "conv", terminalId: "term-1", kind: "completed", bytesBase64: "" }] }),
    ack: async (_owner, cursor) => { acked.push(cursor) },
  })
  assert.deepEqual(acked, [1, 2])
  await dispatcher.flush("conv")
  const result = await store.invoke("read_terminal_stream", { directory, file: "conversation.db",
    terminal_id: "term-1", command_id: 1 })
  assert.equal(result.error, null)
  assert.equal(Buffer.from(result.value.ansiBase64, "base64").toString(), "abc")
  assert.equal(result.value.completed, true)
})

test("Root native terminal ownership proof enforces exact Send/call/terminal identity without ToolStatus", async t => {
  const { dispatcher } = await fixture(t)
  const buffer = dispatcher.sessionBuffer("conv", "send")
  const snapshot = (sequence, id, name, args) => event(sequence, "sessions_v2", "tool_snapshot", {
    turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
  })
  buffer.push(snapshot(1, "call-a", "TerminalRun", { command: "cmd", pty: false }))
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-a", "term-1"), false)
  buffer.push(event(2, "sessions_v2", "terminal_started", {
    tool_call_id: "call-a", terminal_id: "term-1", pty: false,
  }))
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-a", "term-1"), true)
  assert.equal(dispatcher.ownsActiveTerminalRun("other", "send", "call-a", "term-1"), false)
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "other", "call-a", "term-1"), false)
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-b", "term-1"), false)
  assert.deepEqual(dispatcher.nativeCommands("conv", "send"), [{ conversationId: "conv", terminalId: "term-1" }])
  buffer.push(event(3, "sessions_v2", "tool_result", { call_id: "call-a", result: {
    role: "tool", tool_call_id: "call-a", content: JSON.stringify({ results: [
      { ok: true, value: { terminalId: "term-1", status: "running" }, error: null },
    ] }),
  } }))
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-a", "term-1"), false)
  // Multiple independently created commands inside one TerminalRun remain
  // visible to Root cleanup while a single native command can finish early.
  buffer.push(snapshot(4, "call-b", "TerminalRun", { commands: [{ command: "a" }, { command: "b" }] }))
  buffer.push(event(5, "sessions_v2", "terminal_started", {
    tool_call_id: "call-b", terminal_id: "term-2", pty: false, command_index: 0,
  }))
  buffer.push(event(6, "sessions_v2", "terminal_started", {
    tool_call_id: "call-b", terminal_id: "term-3", pty: false, command_index: 1,
  }))
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-b", "term-2"), true)
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-b", "term-3"), true)
  assert.deepEqual(dispatcher.nativeCommands("conv", "send").map(x => x.terminalId),
    ["term-1", "term-2", "term-3"])
  await dispatcher.dispatchTerminal("conv", {
    readBatch: async () => ({ streamId: "stream", after: 0, through: 1,
      frames: [{ conversationId: "conv", terminalId: "term-2", kind: "completed", bytesBase64: "" }] }),
    ack: async () => {},
  })
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-b", "term-2"), false)
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "call-b", "term-3"), true)
})

test("Root learns PTY terminal ownership from original native result without an early start event", async t => {
  const { dispatcher } = await fixture(t)
  const buffer = dispatcher.sessionBuffer("conv", "send")
  buffer.push(event(1, "sessions_v2", "tool_snapshot", { turn_id: 1, tool_index: 0,
    tool_call: { id: "pty", function: { name: "TerminalRun", arguments: '{"command":"pwd","pty":true}' } },
  }))
  buffer.push(event(2, "sessions_v2", "tool_result", { call_id: "pty", result: {
    role: "tool", tool_call_id: "pty",
    content: JSON.stringify({ results: [{ ok: true, value: { terminalId: "term-pty" }, error: null }] }),
  } }))
  assert.deepEqual(dispatcher.nativeCommands("conv", "send"), [
    { conversationId: "conv", terminalId: "term-pty" },
  ])
  assert.equal(dispatcher.ownsActiveTerminalRun("conv", "send", "pty", "term-pty"), false)
})
