import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createToolEventDispatcher, createSessionEventQueue } from "../dist/dispatcher.public.js"
import { createTerminalDeltaInbox } from "../../session/dist/terminal_delta.public.js"
import { plugin } from "../../../../../plugins/database/dist/index.js"
import { readAllEvents, readTerminalStream } from "../../../../../plugins/database/dist/store.js"

const document = JSON.parse(await readFile(new URL("../../../lib/tool_status/tool_status.json", import.meta.url), "utf8"))
const manifest = JSON.parse(await readFile(new URL("../../../../../plugins/database/plugin.json", import.meta.url), "utf8"))
const ids = new Map(manifest.apis.map(api => [api.name, api.id]))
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
    async receive() { while (!frames.length && !closed) await new Promise(resolve => { wake = resolve }); if (closed) throw Error("closed"); return frames.shift() },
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
      return plugin.invoke({ api: ids.get(name), input })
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

test("native resource queries are run-scoped, UI-independent snapshots for owner cleanup", async () => {
  const f = await fixture()
  try {
    f.select("b")
    const queue = f.dispatcher.sessionBuffer("a", "current-send")
    queue.push(snapshot(1, "TerminalRun", { command: "echo test" }))
    queue.push(result(2, { terminalId: "term-owned", commandId: 1 }))
    await f.dispatcher.flush("a")
    assert.deepEqual(f.dispatcher.nativeCommands("a", "current-send"), [{ conversationId: "a", terminalId: "term-owned", commandId: 1 }])
    assert.deepEqual(f.dispatcher.nativeCommands("a", "other-send"), [])
    assert.deepEqual(f.dispatcher.nativeCommands("b", "current-send"), [])
    const snapshotValue = f.dispatcher.nativeCommands("a", "current-send")
    snapshotValue[0].commandId = 55
    assert.equal(f.dispatcher.nativeCommands("a", "current-send")[0].commandId, 1)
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
      ["view_image", { path: "a.png" }, { kind: "image_asset", asset_id: "sha256:a", mime_type: "image/png", size_bytes: 68 }],
    ]) {
      queue.push(snapshot(sequence++, name, args, 1, name))
      const event = result(sequence++, value, true, name)
      event.data.result.content = [{ type: "input_text", text: event.data.result.content }, { type: "input_image", image_url: src }]
      queue.push(event)
    }
    await f.dispatcher.flush("a")
    const live = f.dispatcher.rows("a")
    assert.equal(live[0].payload.image.src, src)
    assert.equal(live[1].payload.src, src)
    const stored = await readAllEvents(join(f.root, "a"), "conversation.db")
    assert.equal(stored.filter(event => event.type === "tool_result").length, 2)
    assert.equal(stored.find(event => event.type === "tool_result").data.result.content[1].image_url, src)
    const restored = createToolEventDispatcher({ document,
      locateConversation: owner => ({ directory: join(f.root, owner), file: "conversation.db" }),
      database: { invoke: (name, input) => plugin.invoke({ api: ids.get(name), input }) },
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
    q.push(snapshot(1)); await f.dispatcher.flush("a")
    assert.equal(f.buffers.a.snapshot()[0].lifecycle.status, "running")
    f.select("b")
    q.push(result(2)); await f.dispatcher.flush("a")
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

test("processing failure after read retains the batch and original six-field cause", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1)); f.failDb()
    await assert.rejects(f.dispatcher.flush("a"), error => error === nativeError)
    assert.equal(q.readBatch().events.length, 1)
    await f.dispatcher.flush("a")
    assert.equal(q.readBatch().events.length, 0)
    assert.equal((await readAllEvents(join(f.root, "a"), "conversation.db")).length, 1)
    assert.equal(f.errors[0], nativeError)
  } finally { await f.close() }
})

test("UI failure cannot prevent DB persistence or processed acknowledgement", async () => {
  const f = await fixture()
  try {
    f.failUi(true)
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1), result(2)); await f.dispatcher.flush("a")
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
    q.push(snapshot(1, "TerminalRun", { command: "echo emoji" })); await f.dispatcher.flush("a")
    if (!early) { q.push(result(2, { terminal_id: "term-a", command_id: 1 })); await f.dispatcher.flush("a") }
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
      q.push(result(2, { terminal_id: "term-a", command_id: 1 })); await f.dispatcher.flush("a")
    }
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed")
    assert.equal(f.dispatcher.rows("a")[0].payload.stream.ansiBase64, emoji.toString("base64"))
    assert.equal((await inbox.readBatch("a")).frames.length, 0)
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

test("lost final ACK retries without duplicate bytes, while another command finish cannot close the bubble", async () => {
  const f = await fixture(), hub = fakeHub(), inbox = createTerminalDeltaInbox(hub, { workerCount: 2 })
  try {
    await inbox.start()
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "TerminalRun", { command: "test" }), result(2, { terminal_id: "term-a", command_id: 1 })); await f.dispatcher.flush("a")
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "output", bytesBase64: b64("one") })
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 2, kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 2)
    await f.dispatcher.dispatchTerminal("a", inbox)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "running")
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    let first = true
    const faulty = { readBatch: id => inbox.readBatch(id), async ack(id, cursor) {
      if (first) { first = false; throw nativeError }
      await inbox.ack(id, cursor)
    } }
    await assert.rejects(f.dispatcher.dispatchTerminal("a", faulty), e => e === nativeError)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "running")
    assert.equal((await inbox.peek("a")).length, 1)
    await f.dispatcher.dispatchTerminal("a", faulty)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed")
    assert.equal((await readTerminalStream(join(f.root, "a"), "conversation.db", "term-a", 1)).ansiBase64, b64("one"))
  } finally { await inbox.close(); await f.close() }
})

test("same call IDs across turns, runs and conversations retain separate row ownership", async () => {
  const f = await fixture()
  try {
    for (const owner of ["a", "b"]) {
      const q = f.dispatcher.sessionBuffer(owner, "run-1")
      q.push(snapshot(1), result(2), snapshot(3, "read", { filePath: "other.ts" }, 2), result(2), result(4))
      await f.dispatcher.flush(owner)
      assert.equal(f.dispatcher.rows(owner).length, 2)
      assert.ok(f.dispatcher.rows(owner).every(row => row.lifecycle.status === "completed"))
      assert.equal((await readAllEvents(join(f.root, owner), "conversation.db")).length, 4)
    }
    const nextRun = f.dispatcher.sessionBuffer("a", "run-2")
    nextRun.push(snapshot(1), result(2)); await f.dispatcher.flush("a")
    assert.equal(new Set([...f.dispatcher.rows("a"), ...f.dispatcher.rows("b")].map(row => row.id)).size, 5)
  } finally { await f.close() }
})

test("failed command creation has its own terminal state and preserves the native error", async () => {
  const f = await fixture()
  try {
    const q = f.dispatcher.sessionBuffer("a", "run-1")
    q.push(snapshot(1, "TerminalRun", { command: "missing.exe" }), result(2, null, false)); await f.dispatcher.flush("a")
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
    q.push(snapshot(1, "TerminalRun", { command: "test" }), result(2, { terminal_id: "term-a", command_id: 1 })); await f.dispatcher.flush("a")
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "completed", bytesBase64: "" })
    await waitFrames(inbox, "a", 1)
    const lostReply = { readBatch: owner => inbox.readBatch(owner), async ack(owner, cursor) {
      await inbox.ack(owner, cursor)
      throw nativeError
    } }
    await assert.rejects(f.dispatcher.dispatchTerminal("a", lostReply), e => e === nativeError)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "running")
    assert.equal((await inbox.peek("a")).length, 0)
    await f.dispatcher.dispatchTerminal("a", inbox)
    assert.equal(f.dispatcher.rows("a")[0].lifecycle.status, "completed")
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
    await f.dispatcher.flush("a")
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "output", bytesBase64: b64("wake") })
    hub.send({ conversationId: "a", terminalId: "term-a", commandId: 1, kind: "completed", bytesBase64: "" })
    for (let attempt = 0; attempt < 100 && !f.dispatcher.rows("a").every(r => r.lifecycle.status === "completed"); attempt++)
      await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(f.dispatcher.rows("a").every(r => r.lifecycle.status === "completed"))
    assert.ok(f.dispatcher.rows("a").every(r => r.payload.stream.ansiBase64 === b64("wake")))
  } finally { stop(); await inbox.close(); await f.close() }
})
