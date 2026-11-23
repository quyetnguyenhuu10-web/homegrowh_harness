import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createToolEventDispatcher, createSessionEventQueue } from "../dist/dispatcher.public.js"
import { createTerminalDeltaInbox } from "../../session/dist/terminal_delta.public.js"
import { createConversationStore } from "../../../../../lib/conversation-store/dist/index.js"

const document = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const store = createConversationStore()
async function readAllEvents(directory, file) {
  const reply = await store.invoke("read_all", { directory, file })
  assert.equal(reply.error, null)
  return reply.value
}
async function readTerminalStream(directory, file, terminal_id, command_id) {
  const reply = await store.invoke("read_terminal_stream", { directory, file, terminal_id, command_id })
  assert.equal(reply.error, null)
  return reply.value
}
const nativeError = { source: "native", operation: "CreateProcessW", type: "system_error", message: "denied", data: [{ code: 5 }], causes: [] }
const raw = (sequence, type, data) => ({ kind: "event", sequence, timestamp_ms: sequence + 100, source: "sessions_v2", level: 1, type, references: [], data })
const snapshot = (sequence, name = "read", args = { filePath: "a.ts" }, turn = 1, id = "call") => raw(sequence, "tool_snapshot", {
  turn_id: turn, tool_index: 0, ready: true, tool_call: { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
})
const result = (sequence, value = { output: "ok" }, ok = true, id = "call") => raw(sequence, "tool_result", {
  call_id: id, result: { role: "tool", tool_call_id: id, content: JSON.stringify({ results: [{ ok, value: ok ? value : null, error: ok ? null : nativeError }] }) },
})
const b64 = text => Buffer.from(text).toString("base64")
function buffer() {
  let rows = []
  return { snapshot: () => rows.slice(), append: item => { rows.push(structuredClone(item)) },
    clear: () => { rows = [] }, update(id, item) {
      const index = rows.findIndex(row => row.id === id)
      if (index < 0) return false
      rows[index] = structuredClone(item)
      return true
    } }
}
function fakeHub() {
  const frames = []; let wake; let closed = false
  return { endpoint: "test-hub", async register() { return "inbox" },
    async receive() { while (!frames.length) { if (closed) break; await new Promise(resolve => { wake = resolve }) } if (closed) throw Error("closed"); return frames.shift() },
    send(frame) { frames.push({ kind: "data", payload: Buffer.from(JSON.stringify(frame)) }); wake?.(); wake = null },
    close() { closed = true; wake?.() } }
}
async function waitFrames(inbox, owner, length) {
  for (let i = 0; i < 100; i++) {
    if ((await inbox.peek(owner)).length === length) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail("worker delivery timeout")
}
async function fixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "hh-dispatch-"))
  let selected = "a", live = true, failDb = false, failUi = false
  const buffers = { a: buffer(), b: buffer() }
  const errors = []
  const dispatcher = createToolEventDispatcher({ document, autoDispatch: false, now: () => 1000,
    locateConversation: owner => ({ directory: join(root, owner), file: "conversation.db" }),
    database: { async invoke(name, input) {
      if (failDb) { failDb = false; return { value: null, error: nativeError } }
      return store.invoke(name, input)
    } },
    ui: { bufferFor(owner) { if (failUi) throw nativeError; return selected === owner ? buffers[owner] : null },
      onToolReady(owner, row) { if (live) buffers[owner].append(row) } },
    onError: error => errors.push(error), ...options,
  })
  return { root, dispatcher, buffers, errors,
    select: owner => { selected = owner }, live: value => { live = value },
    failDb: () => { failDb = true }, failUi: value => { failUi = value },
    async close() { await dispatcher.dispose(); await rm(root, { recursive: true, force: true }) } }
}

test("Session queue retains an unacknowledged batch and never removes newer pushes", () => {
  const queue = createSessionEventQueue()
  queue.push({ sequence: 1 })
  const first = queue.readBatch()
  first.events[0].sequence = 999
  assert.equal(queue.readBatch().events[0].sequence, 1, "a consumer cannot mutate unacknowledged queue data")
  queue.push({ sequence: 2 })
  assert.throws(() => queue.ack(3), e => e.type === "state_error")
  queue.ack(first.through)
  assert.deepEqual(queue.readBatch(), { after: 1, through: 2, events: [{ sequence: 2 }] })
})

test("serialized queue isolates original events and returned batches, including cycles and binary data", () => {
  const queue = createSessionEventQueue()
  const payload = { value: 7n, binary: new Uint8Array([1, 2, 3]) }
  payload.self = payload
  const first = { sequence: 1, data: payload }
  queue.push(first)
  first.data.value = 999n
  first.data.binary[0] = 99
  const firstBatch = queue.readBatch()
  assert.equal(firstBatch.events[0].data.value, 7n)
  assert.equal(firstBatch.events[0].data.binary[0], 1)
  assert.equal(firstBatch.events[0].data.self, firstBatch.events[0].data)
  firstBatch.events[0].data.binary[1] = 77
  firstBatch.events[0].data.value = 123n
  const retry = queue.readBatch()
  assert.equal(retry.events[0].data.value, 7n)
  assert.deepEqual([...retry.events[0].data.binary], [1, 2, 3])
  assert.equal(retry.events[0].data.self, retry.events[0].data)
  queue.ack(retry.through)
  assert.deepEqual(queue.readBatch(), { after: 1, through: 1, events: [] })
})

test("serialized queue reads bounded batches with per-event ACK and keeps pending events on failure", () => {
  const queue = createSessionEventQueue()
  const events = Array.from({ length: 137 }, (_, i) => ({ sequence: i + 1, data: { text: "s".repeat(1024) } }))
  queue.push(...events)
  assert.equal(queue.readBatch(64).events.length, 64)
  assert.throws(() => queue.ack(65), error => error.type === "state_error")
  queue.ack(63)
  const second = queue.readBatch(64)
  assert.equal(second.after, 63)
  assert.equal(second.events.length, 64)
  assert.equal(second.events[0].sequence, 64)
  assert.equal(second.events.at(-1).sequence, 127)
  queue.ack(second.through)
  assert.deepEqual(queue.readBatch().events.map(event => event.sequence), [128,129,130,131,132,133,134,135,136,137])
  assert.throws(() => queue.push({ sequence: 138 }, { sequence: 139, uncloneable: () => {} }),
    error => error.source === "desktop_event_buffer" && error.operation === "push")
  assert.equal(queue.readBatch().events.length, 10, "failed multi-event push must be atomic")
  assert.throws(() => queue.readBatch(0), error => error.type === "validation_error")
  queue.ack(137)
  assert.equal(queue.readBatch().events.length, 0)
})

test("cyclic native event payload commits and ACKs without suspending its conversation lane", async () => {
  const f = await fixture()
  try {
    const detail = { message: "retryable" }
    detail.self = detail
    const queue = f.dispatcher.sessionBuffer("a", "run-cyclic")
    queue.push(raw(1, "command_finished", { command: "request_status", detail }))
    f.dispatcher.sessionFinished("a", "run-cyclic")
    await f.dispatcher.flush("a")
    assert.equal(queue.readBatch().events.length, 0, "durable delivery must ACK the circular event")
    const events = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.deepEqual(events.map(e => e.data), [{ command: "request_status", detail: {
      message: "retryable", self: { $hh_type: "circular_reference", path: "#/detail" },
    } }])
    assert.equal(f.errors.length, 0)
  } finally { await f.close() }
})

test("MCP EventPort origin creates a live renderer row and restores its JSON result from DB", async () => {
  const f = await fixture()
  const origin = { kind: "mcp", server_id: "github", server_name: "GitHub MCP", generation: "g1", tool_name: "search" }
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-mcp")
    const start = snapshot(1, "mcp_a1b2c3d4_search", { query: "issue" }, 1, "mcp-call")
    start.data.origin = origin
    q.push(start)
    assert.deepEqual(f.buffers.a.snapshot().map(row => ({
      name: row.name, mcpName: row.payload.mcpName, status: row.lifecycle.status,
    })), [{ name: "mcp", mcpName: "GitHub MCP", status: "running" }])
    const end = result(2, { issues: [{ id: 12 }] }, true, "mcp-call")
    end.data.origin = origin
    q.push(end)
    f.dispatcher.sessionFinished("a", "run-mcp")
    await f.dispatcher.flush("a")
    const live = f.dispatcher.rows("a")
    assert.equal(live.length, 1)
    assert.equal(live[0].lifecycle.status, "completed")
    assert.equal(live[0].payload.rawResult, end.data.result.content)
    const stored = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.deepEqual(stored.filter(e => e.type === "tool_snapshot" || e.type === "tool_result")
      .map(e => e.data.origin), [origin, origin])
    const restored = createToolEventDispatcher({ document,
      locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }),
      database: store,
    })
    try { assert.deepEqual(await restored.restore("a"), live) }
    finally { await restored.dispose() }
  } finally { await f.close() }
})

test("Workspace MCP result origin completes a native Session snapshot without changing its schema", async () => {
  const f = await fixture()
  const origin = { kind: "mcp", server_id: "github", server_name: "GitHub MCP",
    generation: "g2", tool_name: "search" }
  try {
    const q = f.dispatcher.sessionBuffer("a", "workspace-mcp")
    const nativeSnapshot = snapshot(1, "mcp_b7_search", { query: "issue" }, 2, "mcp-workspace")
    q.push(nativeSnapshot)
    assert.equal(f.buffers.a.snapshot().length, 0,
      "Session does not own Workspace MCP routing metadata")
    const workspaceResult = result(2, { issues: [{ id: 37 }] }, true, "mcp-workspace")
    workspaceResult.data.origin = origin
    q.push(workspaceResult)
    const live = f.dispatcher.rows("a")
    assert.equal(live.length, 1)
    assert.equal(live[0].name, "mcp")
    assert.equal(live[0].payload.mcpName, "GitHub MCP")
    assert.equal(live[0].lifecycle.status, "completed")
    assert.equal(live[0].lifecycle.startedAtMs, nativeSnapshot.timestamp_ms)
    f.dispatcher.sessionFinished("a", "workspace-mcp")
    await f.dispatcher.flush("a")
    const saved = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.equal(saved[0].data.origin, undefined)
    assert.deepEqual(saved[1].data.origin, origin)
    const restored = createToolEventDispatcher({ document,
      locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }),
      database: store,
    })
    try { assert.deepEqual(await restored.restore("a"), live) }
    finally { await restored.dispose() }
    assert.equal(f.errors.length, 0)
  } finally { await f.close() }
})

test("Workspace HTTP result uses unchanged sessions_v2 DSL and completes the existing tool row", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "workspace-send")
    q.push(snapshot(1, "read", { filePath: "a.ts" }, 3, "workspace-call"))
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "running")
    const originalContent = JSON.stringify({ results: [{ ok: true,
      value: { output: "direct Workspace result" }, error: null }] })
    q.push({ ...result(2, { output: "direct Workspace result" }, true, "workspace-call"),
      source: "sessions_v2", data: { call_id: "workspace-call",
        tool_name: "read", result: {
          role: "tool", tool_call_id: "workspace-call", content: originalContent,
        } } })
    const live = f.buffers.a.snapshot()
    assert.equal(live.length, 1)
    assert.equal(live[0].lifecycle.status, "completed",
      "Workspace result must update UI even before native emits tool_result")
    assert.match(JSON.stringify(live[0].payload), /direct Workspace result/)
    // Workspace authored the original native-shaped result over HTTP.
    // No second Session emitter and no new source/schema are necessary.
    assert.deepEqual(q.readBatch().events.map(event => [event.source, event.type]),
      [["sessions_v2", "tool_snapshot"], ["sessions_v2", "tool_result"]])
    assert.equal(f.dispatcher.rows("a").length, 1)
    f.dispatcher.sessionFinished("a", "workspace-send")
    await f.dispatcher.flush("a")
    const stored = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.deepEqual(stored.map(event => event.type), ["tool_snapshot", "tool_result"])
    assert.equal(stored[1].source, "sessions_v2")
    assert.deepEqual(Object.keys(stored[1].data).sort(), ["call_id", "result", "tool_name"])
    assert.equal(f.errors.length, 0)
  } finally { await f.close() }
})

test("original-schema Workspace result follows the Session snapshot into the right Send", async () => {
  const f = await fixture()
  try {
    const a = f.dispatcher.sessionBuffer("a", "send-a")
    f.dispatcher.sessionBuffer("b", "send-b")
    const originalContent = JSON.stringify({ results: [{ ok: true,
      value: { output: "early Workspace result" }, error: null }] })
    const delivered = { ...result(2, { output: "early Workspace result" }, true, "call-5"),
      source: "sessions_v2", data: { call_id: "call-5", tool_name: "read",
        result: { role: "tool", tool_call_id: "call-5", content: originalContent } } }
    assert.equal(f.buffers.a.snapshot().length, 0)
    assert.equal(f.buffers.b.snapshot().length, 0)
    a.push(snapshot(1, "read", { filePath: "b.ts" }, 5, "call-5"))
    a.push(delivered)
    assert.equal(f.buffers.a.snapshot().length, 1)
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "completed")
    assert.equal(f.buffers.b.snapshot().length, 0)
    assert.deepEqual(a.readBatch().events.map(event => event.type), ["tool_snapshot", "tool_result"])
    f.dispatcher.sessionFinished("a", "send-a")
    await f.dispatcher.flush("a")
    assert.equal(f.dispatcher.rows("a").length, 1)
    assert.equal(f.errors.length, 0)
  } finally { await f.close() }
})

test("Workspace Execute child snapshots/results use the original native batch schema", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "execute-send")
    const childId = "execute-parent/child/0"
    const childSnapshot = { ...snapshot(1, "read", { filePath: "a.ts" }, 9, childId),
      source: "sessions_v2", type: "tool_batch_snapshot" }
    childSnapshot.data.batch_parent_call_id = "execute-parent"
    childSnapshot.data.batch_child_id = "one"
    const childResult = { ...result(2, { output: "Workspace child content" }, true, childId),
      source: "sessions_v2", type: "tool_batch_result" }
    childResult.data.batch_parent_call_id = "execute-parent"
    childResult.data.batch_child_id = "one"
    delete childResult.data.turn_id
    delete childResult.data.tool_index
    q.push(childSnapshot, childResult)
    assert.equal(f.buffers.a.snapshot().length, 1)
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "completed")
    assert.match(JSON.stringify(f.buffers.a.snapshot()[0].payload), /Workspace child content/)
    f.dispatcher.sessionFinished("a", "execute-send")
    await f.dispatcher.flush("a")
    const saved = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.deepEqual(saved.map(event => [event.source, event.type]), [
      ["sessions_v2", "tool_batch_snapshot"], ["sessions_v2", "tool_batch_result"],
    ])
    assert.equal(f.errors.length, 0)
  } finally { await f.close() }
})

test("native resource queries are run-scoped, UI-independent snapshots for owner cleanup", async () => {
  const f = await fixture()
  try {
    f.select("b")
    const queue = f.dispatcher.sessionBuffer("a", "current-send")
    queue.push(snapshot(1, "TerminalRun", { command: "echo test" }))
    queue.push(result(2, { terminalId: "term-owned" }))
    f.dispatcher.sessionFinished("a", "current-send")
    await f.dispatcher.flush("a")
    assert.deepEqual(f.dispatcher.nativeCommands("a", "current-send"), [{ conversationId: "a", terminalId: "term-owned" }])
    assert.deepEqual(f.dispatcher.nativeCommands("a", "other-send"), [])
    assert.deepEqual(f.dispatcher.nativeCommands("b", "current-send"), [])
    const snapshotValue = f.dispatcher.nativeCommands("a", "current-send")
    snapshotValue[0].terminalId = "term-tampered"
    assert.equal(f.dispatcher.nativeCommands("a", "current-send")[0].terminalId, "term-owned")
    assert.equal(f.buffers.a.snapshot().length, 0)
  } finally { await f.close() }
})

test("both image tool sources survive live delivery and a fresh dispatcher restores them from unchanged DB parts", async () => {
  const f = await fixture()
  const src = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/qXcAAAAASUVORK5CYII="
  try {
    const queue = f.dispatcher.sessionBuffer("a", "images")
    let sequence = 1
    for (const [name, args, value] of [
      ["ComputerScreenshotWindow", { window: "1" }, { mime: "image/png", width: 1, height: 1 }],
      ["view_image", { images: [{ path: "a.png" }] }, { images: [{ index: 0, path: "a.png", mime_type: "image/png", width: 1, height: 1 }] }],
    ]) {
      queue.push(snapshot(sequence++, name, args, 1, name))
      const event = result(sequence++, value, true, name)
      event.data.result.content = [{ type: "input_text", text: event.data.result.content }, { type: "input_image", image_url: src }]
      queue.push(event)
    }
    f.dispatcher.sessionFinished("a", "images")
    await f.dispatcher.flush("a")
    const live = f.dispatcher.rows("a")
    assert.equal(live[0].payload.image.src, src)
    assert.deepEqual(live[1].payload.requestedImages, [{ path: "a.png" }])
    assert.equal(live[1].payload.images[0].src, src)
    const stored = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.equal(stored.filter(event => event.type === "tool_result").length, 2)
    assert.equal(stored.find(event => event.type === "tool_result").data.result.content[1].image_url, src)
    const restored = createToolEventDispatcher({ document,
      locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }),
      database: store,
    })
    try { assert.deepEqual(await restored.restore("a"), live) }
    finally { await restored.dispose() }
  } finally { await f.close() }
})

test("all native Session control events preserve bigint command/sequence identities", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-uint64")
    q.push({ ...raw(0, "command_finished", { command_id: 18446744073709551615n }),
      kind: "command_finished", source: "session_runtime", sequence: 18446744073709551615n,
      command_id: 18446744073709551615n })
    f.dispatcher.sessionFinished("a", "run-uint64")
    await f.dispatcher.flush("a")
    const events = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.equal(events[0].sequence, 18446744073709551615n)
    assert.equal(events[0].command_id, 18446744073709551615n)
  } finally { await f.close() }
})

test("full ordinary lifecycle persists independently of selected conversation and loaded rows", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1))
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "running")
    f.select("b")
    q.push(result(2))
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "running", "hidden conversation gets no visual update")
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 2)
    f.select("a"); f.dispatcher.refresh("a")
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "completed")
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.startedAtMs, 101)
    f.buffers.a.clear()
    f.dispatcher.refresh("a")
    assert.equal(f.buffers.a.snapshot().length, 0, "unloaded row must not be reinserted")
  } finally { await f.close() }
})

test("Web Search successful hits finish the original row and survive DB restoration", async () => {
  const f = await fixture()
  try {
    const hits = [{ title: "Documentation", url: "https://example.test/docs", snippet: "Reference", engine: "bing" }]
    const webResult = { action: "search", query: "API docs", engine: "bing", engines: ["bing"], results: hits }
    const q = f.dispatcher.sessionBuffer("a", "web-search")
    q.push(snapshot(1, "web", { action: "search", query: "API docs" }))
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "running")
    const response = result(2, webResult)
    // This is the real Tool Runtime envelope; the search hits must not be parsed as it.
    q.push(response)
    f.dispatcher.sessionFinished("a", "web-search")
    await f.dispatcher.flush("a")
    const [finished] = f.dispatcher.rows("a")
    assert.equal(finished.lifecycle.status, "completed")
    assert.deepEqual(finished.payload.result, webResult)
    assert.equal(f.errors.length, 0)
    const restored = createToolEventDispatcher({ document,
      locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }),
      database: store,
    })
    try { assert.deepEqual(await restored.restore("a"), [finished]) }
    finally { await restored.dispose() }
  } finally { await f.close() }
})

test("processing failure after read retains the batch and original six-field cause", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1)); f.failDb()
    f.dispatcher.sessionFinished("a", "run-1")
    await assert.rejects(f.dispatcher.flush("a"), error => error === nativeError)
    assert.equal(q.readBatch().events.length, 1)
    await f.dispatcher.flush("a")
    assert.equal(q.readBatch().events.length, 0)
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 1)
    assert.equal(f.errors[0], nativeError)
  } finally { await f.close() }
})

test("live tools continue when SQLite fails; receipts remain pending and recover without duplicates", async () => {
  const states = []
  const f = await fixture({ liveProjection: true,
    onPersistence: (owner, pending, failure) => states.push({ owner, pending, failure }) })
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-live")
    f.failDb()
    q.push(snapshot(1))
    // The model/tool pipeline reports live state without treating it as a DB commit.
    assert.equal(f.buffers.a.snapshot().length, 1)
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "running")
    q.push(result(2))
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "completed")
    f.dispatcher.sessionFinished("a", "run-live")
    await assert.rejects(f.dispatcher.flush("a"), error => error === nativeError)
    assert.equal(q.pending(), 2)
    assert.deepEqual(await readAllEvents(join(f.root, "a"), "conversation.db"), [])
    assert.deepEqual(states.at(-1), { owner: "a", pending: 2, failure: nativeError })
    await f.dispatcher.flush("a")
    assert.equal(q.pending(), 0)
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 2)
    assert.deepEqual(states.at(-1), { owner: "a", pending: 0, failure: null })
    await f.dispatcher.flush("a")
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 2)
    assert.equal(f.buffers.a.snapshot().length, 1)
  } finally { await f.close() }
})

test("SQLite commit hang is invisible to native Session/renderer and never emits a live backlog timeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-stalled-db-"))
  let release
  const gate = new Promise(done => { release = done })
  const states = []
  const rows = buffer()
  let entered
  const commitEntered = new Promise(done => { entered = done })
  const dispatcher = createToolEventDispatcher({
    document, liveProjection: true, persistenceStallMs: 25, autoDispatch: false,
    locateConversation: owner => ({ directory: join(root, owner), file: "conversation.db" }),
    database: { async invoke(name, input) {
      if (name === "commit_session_delivery") { entered(); await gate }
      return store.invoke(name, input)
    } },
    ui: { bufferFor: () => rows, onToolReady: (_owner, row) => rows.append(row) },
    onPersistence: (owner, pending, failure) => states.push({ owner, pending, failure }),
  })
  try {
    const queue = dispatcher.sessionBuffer("a", "run-hung")
    queue.push(snapshot(1), result(2))
    assert.equal(rows.snapshot()[0].lifecycle.status, "completed")
    dispatcher.sessionFinished("a", "run-hung")
    const delivery = dispatcher.flush("a")
    // If journaling/staging fails before commit is entered, preserve that
    // original rejection instead of waiting forever for a signal that cannot
    // be emitted. Do not set a synthetic deadline or terminate the test host.
    const first = await Promise.race([
      commitEntered.then(() => ({ kind: "entered" })),
      delivery.then(() => ({ kind: "completed" }), cause => ({ kind: "failed", cause })),
    ])
    if (first.kind === "failed") throw first.cause
    assert.equal(first.kind, "entered", "Delivery finished before entering the blocked commit")
    await new Promise(done => setTimeout(done, 60))
    assert.equal(states.length, 0, "DB latency is not an error on the live Session")
    assert.equal(queue.pending(), 2, "a transport timeout is NOT a DB ACK")
    release()
    await delivery
    assert.equal(queue.pending(), 0)
    assert.deepEqual(states.at(-1), { owner: "a", pending: 0, failure: null })
    assert.equal((await readAllEvents(join(root, "a"), "conversation.db")).length, 2)
  } finally {
    release()
    await dispatcher.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test("automatic DB rejection after native events are queued leaves completed RAM and retries the original receipts", async () => {
  let failOnce = true
  const states = []
  let failed
  const failedSignal = new Promise(resolve => { failed = resolve })
  const f = await fixture({ autoDispatch: true, onPersistence(owner, pending, failure) {
    states.push({ owner, pending, failure })
    if (failure) failed()
  }, database: { async invoke(name, input) {
    if (name === "commit_session_delivery" && failOnce) {
      failOnce = false
      return { value: null, error: nativeError }
    }
    return store.invoke(name, input)
  } } })
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-failing-db")
    q.push(snapshot(1), result(2))
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed",
      "native tool result projects before SQLite attempts to commit")
    f.dispatcher.sessionFinished("a", "run-failing-db")
    await failedSignal
    assert.equal(q.pending(), 2, "failed DB receipt must not be acknowledged")
    assert.equal(f.errors[0], nativeError, "the original six-field DB error is retained")
    assert.equal(states.at(-1).failure, nativeError)
    await f.dispatcher.flush("a")
    assert.equal(q.pending(), 0)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed")
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 2)
    assert.deepEqual(states.at(-1), { owner: "a", pending: 0, failure: null })
  } finally { await f.close() }
})

test("a never-resolving end-of-Session commit cannot block the next Session's RAM or native terminal completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-stuck-db-"))
  const rows = buffer(), failures = []
  const acks = []
  let appendCalled
  const begun = new Promise(resolve => { appendCalled = resolve })
  const blocked = new Promise(() => {})
  const dispatcher = createToolEventDispatcher({ document, maxPendingDeliveries: 4,
    locateConversation: () => ({ directory: root, file: "conversation.db" }),
    database: { invoke(name, input) {
      if (name === "commit_session_delivery") { appendCalled(); return blocked }
      return store.invoke(name, input)
    } },
    ui: { bufferFor: () => rows, onToolReady: (_owner, row) => rows.append(row) },
    onPersistence: (_owner, _pending, issue) => { if (issue) failures.push(issue) },
  })
  try {
    const q = dispatcher.sessionBuffer("a", "run-forever")
    q.push(snapshot(1, "TerminalRun", { command: "echo hello" }), result(2, { terminal_id: "term-a", command_id: 1 }))
    dispatcher.sessionFinished("a", "run-forever")
    await begun
    assert.equal(dispatcher.rows("a")[0].lifecycle.status, "running")
    await dispatcher.dispatchTerminal("a", {
      async readBatch() { return { streamId: "stream-a", after: 0, through: 2, frames: [
        { conversationId: "a", terminalId: "term-a", commandId: 1,
          kind: "output", bytesBase64: b64("done") },
        { conversationId: "a", terminalId: "term-a", commandId: 1,
          kind: "completed", bytesBase64: "" },
      ] } },
      async ack(_owner, cursor) { acks.push(cursor) },
    })
    assert.deepEqual(acks, [1, 2], "terminal acknowledgements are independent of the blocked DB")
    assert.equal(rows.snapshot()[0].lifecycle.status, "completed")
    assert.equal(dispatcher.rows("a")[0].payload.stream.ansiBase64, b64("done"))
    const next = dispatcher.sessionBuffer("a", "run-next")
    for (let sequence = 3; sequence < 100; sequence++)
      next.push(raw(sequence, "command_finished", { command: "request_status", command_id: sequence }))
    assert.equal(q.pending(), 2, "blocked commit retains original Session inputs")
    assert.equal(next.pending(), 97, "the following Session stays in RAM without a DB backlog cap")
    assert.equal(failures.filter(issue => issue.type === "resource_exhausted").length, 0)
    assert.equal(rows.snapshot()[0].lifecycle.status, "completed")
    next.push(snapshot(101, "read", { filePath: "after-overflow.ts" }, 1, "after-overflow"),
      result(102, { output: "still running" }, true, "after-overflow"))
    assert.equal(dispatcher.rows("a").length, 2)
    assert.equal(rows.snapshot().at(-1).lifecycle.status, "completed",
      "a full DB queue must not kill the next native tool lifecycle")
    assert.equal(next.pending(), 99)
    const closed = await Promise.race([
      dispatcher.dispose().then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 150)),
    ])
    assert.equal(closed, true, "a hung SQLite invoke cannot hold dispatcher shutdown")
  } finally {
    await dispatcher.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test("UI failure cannot prevent DB persistence or processed acknowledgement", async () => {
  const f = await fixture()
  try {
    f.failUi(true)
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1), result(2))
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
    assert.equal(q.readBatch().events.length, 0)
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 2)
    assert.equal(f.errors.length, 2)
    f.failUi(false)
    f.buffers.a.append(f.dispatcher.rows("a")[0]); f.dispatcher.refresh("a")
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "completed")
  } finally { await f.close() }
})

for (const early of [true, false]) test(`real workers + SQLite: PTY ${early ? "before" : "after"} result, partial UTF-8 and finish`, async () => {
  const f = await fixture(), hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 4 })
  try {
    await inbox.start()
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "TerminalRun", { command: "echo emoji" }))
    if (!early) q.push(result(2, { terminal_id: "term-a", command_id: 1 }))
    const emoji = Buffer.from("\x1b[31m😀\x1b[0m\n")
    for (const bytes of [emoji.subarray(0, 7), emoji.subarray(7)]) hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "output", bytesBase64: bytes.toString("base64") })
    await waitFrames(inbox, "a", 2)
    await f.dispatcher.dispatchTerminal("a", inbox)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "running")
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    f.select("b") // Finish must persist while its UI is closed.
    await f.dispatcher.dispatchTerminal("a", inbox)
    if (early) {
      assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "running")
      q.push(result(2, { terminal_id: "term-a", command_id: 1 }))
    }
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed")
    assert.equal(f.dispatcher.rows("a")[0].payload.stream.ansiBase64, emoji.toString("base64"))
    assert.equal((await inbox.readBatch("a")).frames.length, 0)
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
    const events = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.equal(events.length, 2)
    assert.equal(events[1].data.result.content.includes("ansiBase64"), false)
    const other = await fixture({ locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }) })
    try {
      const restored = await other.dispatcher.restore("a")
      assert.equal(restored[0].id, f.dispatcher.rows("a")[0].id)
      assert.equal(restored[0].lifecycle.status, "completed")
      assert.equal(restored[0].payload.stream.completed, true)
      assert.equal(restored[0].payload.stream.ansiBase64, emoji.toString("base64"))
    } finally { await other.close() }
  } finally { await inbox.close(); await f.close() }
})

for (const { toolName, reuse } of [
  { toolName: "TerminalRun", reuse: false },
  { toolName: "TerminalRun", reuse: true },
  { toolName: "TerminalWrite", reuse: true },
]) test(`${toolName} ${reuse ? "reused" : "new"} terminal batch keeps command streams independent until the final receipt`, async () => {
  const f = await fixture(), hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 4 })
  try {
    await inbox.start()
    const q = f.dispatcher.sessionBuffer("a", "batch-run")
    const entries = [
      { index: 0, terminalId: "term-first", command: "echo first", status: "running", logPath: "first.log" },
      { index: 1, terminalId: "term-second", command: "echo second", status: "running", logPath: "second.log" },
    ]
    q.push(snapshot(1, toolName, { commands: ["echo first", "echo second"],
      ...(reuse ? { terminalId: "term-a" } : {}) }, 1, "batch-call"),
      result(2, { terminalId: "term-a", action: toolName === "TerminalRun" ? "run" : "write",
        batch: true, commands: entries }, true, "batch-call"))
    assert.deepEqual(f.dispatcher.nativeCommands("a", "batch-run").map(entry => entry.terminalId), ["term-first", "term-second"])
    hub.send({ conversationId: "a", terminalId: "term-second", kind: "output", bytesBase64: b64("SECOND") })
    hub.send({ conversationId: "a", terminalId: "term-first", kind: "output", bytesBase64: b64("FIRST") })
    await waitFrames(inbox, "a", 2)
    await f.dispatcher.dispatchTerminal("a", inbox)
    let row = f.dispatcher.rows("a")[0]
    assert.equal(row.lifecycle.status, "running")
    assert.deepEqual(row.payload.streams.map(item => item.ansiBase64), [b64("FIRST"), b64("SECOND")])
    hub.send({ conversationId: "a", terminalId: "term-second", kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    await f.dispatcher.dispatchTerminal("a", inbox)
    row = f.dispatcher.rows("a")[0]
    assert.equal(row.lifecycle.status, "running", "finishing one command cannot finish the parent row")
    assert.deepEqual(row.payload.streams.map(item => item.completed), [false, true])
    hub.send({ conversationId: "a", terminalId: "term-first", kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    await f.dispatcher.dispatchTerminal("a", inbox)
    row = f.dispatcher.rows("a")[0]
    assert.equal(row.lifecycle.status, "completed")
    assert.deepEqual(row.payload.streams.map(item => item.completed), [true, true])
    f.dispatcher.sessionFinished("a", "batch-run")
    await f.dispatcher.flush("a")
    const restored = await fixture({ locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }) })
    try {
      const [historical] = await restored.dispatcher.restore("a")
      assert.equal(historical.lifecycle.status, "completed")
      assert.deepEqual(historical.payload.streams.map(item => item.ansiBase64), [b64("FIRST"), b64("SECOND")])
    } finally { await restored.close() }
  } finally { await inbox.close(); await f.close() }
})

for (const toolName of ["TerminalRun", "TerminalWrite"]) test(`${toolName} mixed launch failure keeps result index and finishes only the started native command`, async () => {
  const f = await fixture(), hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 2 })
  try {
    await inbox.start()
    const q = f.dispatcher.sessionBuffer("a", "run-partial-batch")
    const failed = { index: 0, command: "missing.exe", terminalId: "term-failed", status: "failed",
      error: nativeError }
    const started = { index: 1, command: "echo success", terminalId: "term-started",
      status: "running", logPath: "started.log" }
    q.push(snapshot(1, toolName, { commands: ["missing.exe", "echo success"],
      ...(toolName === "TerminalWrite" ? { terminalId: "term-a" } : {}) }, 1, "partial"),
      result(2, { terminalId: "term-a", batch: true, commands: [failed, started] }, true, "partial"))
    assert.deepEqual(f.dispatcher.nativeCommands("a", "run-partial-batch"), [
      { conversationId: "a", terminalId: "term-started" },
    ])
    let [row] = f.dispatcher.rows("a")
    assert.equal(row.lifecycle.status, "running")
    assert.equal(row.payload.result.commands[0].status, "failed")
    assert.deepEqual(row.payload.streams.map(item => item.index), [1])
    hub.send({ conversationId: "a", terminalId: "term-started",
      kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    await f.dispatcher.dispatchTerminal("a", inbox)
    ;[row] = f.dispatcher.rows("a")
    assert.equal(row.lifecycle.status, "completed")
    assert.equal(row.payload.result.commands[0].status, "failed")
    assert.equal(row.payload.result.commands[0].error.message, nativeError.message)
    assert.deepEqual(row.payload.streams.map(item => [item.index, item.completed]), [[1, true]])
    f.dispatcher.sessionFinished("a", "run-partial-batch")
    await f.dispatcher.flush("a")
    const restored = await fixture({ locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }) })
    try {
      const [historical] = await restored.dispatcher.restore("a")
      assert.equal(historical.lifecycle.status, "completed")
      assert.deepEqual(historical.payload.streams.map(item => item.index), [1])
    } finally { await restored.close() }
  } finally { await inbox.close(); await f.close() }
})

for (const toolName of ["TerminalRun", "TerminalWrite"]) test(`${toolName} all-failed batch completes without a PTY native command`, async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-no-start")
    q.push(snapshot(1, toolName, { commands: ["not-found"],
      ...(toolName === "TerminalWrite" ? { terminalId: "term-a" } : {}) }, 1, "failed-batch"),
      result(2, { terminalId: "term-a", batch: true, commands: [
        // Even a failed TerminalRun launch receives a generated terminalId
        // from TerminalRegistry::run; no process exists behind that identity.
        { index: 0, command: "not-found", terminalId: "term-failed", status: "failed", error: nativeError },
      ] }, true, "failed-batch"))
    f.dispatcher.sessionFinished("a", "run-no-start")
    await f.dispatcher.flush("a")
    const [row] = f.dispatcher.rows("a")
    assert.equal(row.lifecycle.status, "completed")
    assert.deepEqual(row.payload.streams, [])
    assert.deepEqual(f.dispatcher.nativeCommands("a", "run-no-start"), [])
  } finally { await f.close() }
})

test("lost final ACK retries without duplicate bytes, while another command finish cannot close the bubble", async () => {
  const f = await fixture(), hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 2 })
  try {
    await inbox.start()
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "TerminalRun", { command: "test" }), result(2, { terminal_id: "term-a" }))
    hub.send({ conversationId: "a", terminalId: "term-a", kind: "output", bytesBase64: b64("one") })
    hub.send({ conversationId: "a", terminalId: "term-other", kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 2)
    await f.dispatcher.dispatchTerminal("a", inbox)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "running")
    hub.send({ conversationId: "a", terminalId: "term-a", kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    let first = true
    const faulty = { readBatch: id => inbox.readBatch(id), async ack(id, cursor) {
      if (first) { first = false; throw nativeError }
      await inbox.ack(id, cursor)
    } }
    await assert.rejects(f.dispatcher.dispatchTerminal("a", faulty), e => e === nativeError)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed",
      "the native completion signal is already authoritative in active RAM, regardless of ACK")
    assert.equal((await inbox.peek("a")).length, 1)
    await f.dispatcher.dispatchTerminal("a", faulty)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed")
    assert.equal(f.dispatcher.rows("a")[0].payload.stream.ansiBase64, b64("one"),
      "retrying an ACK must not double-append terminal bytes")
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
    assert.equal((await readTerminalStream(join(f.root, "a"), "conversation.db", "term-a", 1)).ansiBase64, b64("one"))
  } finally { await inbox.close(); await f.close() }
})

test("same call IDs across turns, runs and conversations retain separate row ownership", async () => {
  const f = await fixture()
  try {
    for (const owner of ["a", "b"]) {
      const q = f.dispatcher.sessionBuffer(owner, "run-1")
      q.push(snapshot(1), result(2), snapshot(3, "read", { filePath: "other.ts" }, 2), result(2), result(4))
      f.dispatcher.sessionFinished(owner, "run-1")
      await f.dispatcher.flush(owner)
      assert.equal(f.dispatcher.rows(owner).length, 2)
      assert.ok(f.dispatcher.rows(owner).every(row => row.lifecycle.status === "completed"))
      assert.equal((await readAllEvents(join(f.root, owner), "conversation.db")).length, 4)
    }
    const nextRun = f.dispatcher.sessionBuffer("a", "run-2")
    nextRun.push(snapshot(1), result(2))
    f.dispatcher.sessionFinished("a", "run-2")
    await f.dispatcher.flush("a")
    assert.equal(new Set([...f.dispatcher.rows("a"), ...f.dispatcher.rows("b")].map(row => row.id)).size, 5)
  } finally { await f.close() }
})

test("failed command creation has its own terminal state and preserves the native error", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "TerminalRun", { command: "missing.exe" }), result(2, null, false))
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
    const row = f.dispatcher.rows("a")[0]
    assert.equal(row.lifecycle.status, "completed")
    assert.equal(row.payload.success, false)
    assert.equal(row.payload.failureMessage, "denied")
    const events = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.deepEqual(JSON.parse(events[1].data.result.content).results[0].error, nativeError)
  } finally { await f.close() }
})

test("nonvisual LoadTool calls persist without fabricating a renderer or blocking later tools", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "LoadTool", { group: "files" }, 1, "load"), result(2, { loaded: true }, true, "load"),
      snapshot(3), result(4))
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
    assert.equal(f.dispatcher.rows("a").length, 1)
    assert.equal(f.dispatcher.rows("a")[0].name, "read")
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 4)
  } finally { await f.close() }
})

test("a processed cursor recovers completion when the final ACK reply is lost", async () => {
  const f = await fixture(), hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 2 })
  try {
    await inbox.start()
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "TerminalRun", { command: "test" }), result(2, { terminal_id: "term-a", command_id: 1 }))
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    const lostReply = { readBatch: owner => inbox.readBatch(owner), async ack(owner, cursor) {
      await inbox.ack(owner, cursor)
      throw nativeError
    } }
    await assert.rejects(f.dispatcher.dispatchTerminal("a", lostReply), e => e === nativeError)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed",
      "the completion must never depend on a receipt reaching the Host")
    assert.equal((await inbox.peek("a")).length, 0)
    await f.dispatcher.dispatchTerminal("a", inbox)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed")
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
  } finally { await inbox.close(); await f.close() }
})

test("shared inbox wakeups dispatch automatically and a finish updates both Run and Write links", async () => {
  const f = await fixture(), hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 4 })
  const { connectTerminal } = f.dispatcher
  const stop = connectTerminal(inbox)
  try {
    await inbox.start()
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "TerminalRun", { command: "test" }, 1, "run-call"), result(2, { terminal_id: "term-a", command_id: 1 }, true, "run-call"),
      snapshot(3, "TerminalWrite", { terminal_id: "term-a", text: "x" }, 1, "write-call"), result(4, { terminal_id: "term-a", command_id: 1 }, true, "write-call"))
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "output", bytesBase64: b64("wake") })
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "completed", bytesBase64: "" })
    for (let attempt = 0; attempt < 100 && !f.dispatcher.rows("a").every(r => r.lifecycle.status === "completed"); attempt++)
      await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(f.dispatcher.rows("a").every(r => r.lifecycle.status === "completed"))
    assert.ok(f.dispatcher.rows("a").every(r => r.payload.stream.ansiBase64 === b64("wake")))
    f.dispatcher.sessionFinished("a", "run-1")
    await f.dispatcher.flush("a")
  } finally { stop(); await inbox.close(); await f.close() }
})

test("active RAM finishes two terminal commands despite a blocked SQLite writer; no DB read in live path", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-terminal-live-"))
  const hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 4 })
  const ui = { a: buffer(), b: buffer() }
  let release
  const blocked = new Promise(done => { release = done })
  let blockA = true
  let liveReads = 0
  const dispatcher = createToolEventDispatcher({
    document, liveProjection: true, autoDispatch: false,
    locateConversation: owner => ({ directory: join(root, owner), file: "conversation.db" }),
    database: { async invoke(name, input) {
      if (name === "read_terminal_stream") liveReads++
      if (name === "commit_session_delivery" && input.directory === join(root, "a") && blockA)
        await blocked
      return store.invoke(name, input)
    } },
    ui: {
      bufferFor: owner => ui[owner] ?? null,
      onToolReady: (owner, row) => ui[owner]?.append(row),
    },
  })
  const stop = dispatcher.connectTerminal(inbox)
  try {
    await inbox.start()
    for (const owner of ["a", "b"]) {
      const q = dispatcher.sessionBuffer(owner, `run-${owner}`)
      q.push(snapshot(1, "TerminalRun", { command: `echo ${owner}` }),
        result(2, { terminal_id: `term-${owner}`, command_id: 1 }))
      assert.equal(ui[owner].snapshot()[0].lifecycle.status, "running")
    }
    dispatcher.sessionFinished("a", "run-a")
    // A's persistence starts but never returns. Session B has a separate
    // worker-owned buffer and must not inherit A's DB wait.
    for (const owner of ["a", "b"]) {
      hub.send({ conversationId: owner, terminalId: `term-${owner}`, commandId: 1,
        kind: "output", bytesBase64: b64(`output-${owner}\n`) })
      hub.send({ conversationId: owner, terminalId: `term-${owner}`, commandId: 1,
        kind: "completed", bytesBase64: "" })
    }
    for (let i = 0; i < 200 && ["a", "b"].some(owner =>
      dispatcher.rows(owner)[0]?.lifecycle.status !== "completed"); i++)
      await new Promise(done => setTimeout(done, 5))
    for (const owner of ["a", "b"]) {
      const row = dispatcher.rows(owner)[0]
      assert.equal(row.lifecycle.status, "completed", `Session ${owner} remained running while A DB was blocked`)
      assert.equal(row.payload.stream.completed, true)
      assert.equal(row.payload.stream.ansiBase64, b64(`output-${owner}\n`))
      assert.equal(ui[owner].snapshot()[0].lifecycle.status, "completed",
        "the actual renderer buffer, not just dispatcher RAM, must finish")
      assert.deepEqual((await inbox.peek(owner)), [], "the worker ACK cannot depend on SQLite")
    }
    assert.equal(liveReads, 0, "live terminal state must not consult the database")
    blockA = false
    release()
    dispatcher.sessionFinished("b", "run-b")
    await dispatcher.flush("a")
    await dispatcher.flush("b")
    for (const owner of ["a", "b"])
      assert.equal((await readTerminalStream(join(root, owner), "conversation.db", `term-${owner}`, 1))
        .ansiBase64, b64(`output-${owner}\n`))
  } finally {
    blockA = false
    release()
    stop()
    await inbox.close()
    await dispatcher.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
