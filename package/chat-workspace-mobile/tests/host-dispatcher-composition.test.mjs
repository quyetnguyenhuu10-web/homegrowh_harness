import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const require = createRequire(join(root, "host/desktop/package.json"))
const { build } = require("esbuild")
const toolDocument = JSON.parse(await readFile(join(root, "lib/tool-status/tool_status.json"), "utf8"))
let output
let createHostDispatchers

before(async () => {
  output = await mkdtemp(join(tmpdir(), "hh-host-dispatcher-mobile-"))
  const filename = join(output, "adapter.mjs")
  await build({
    entryPoints: [resolve(root, "package/chat-workspace-mobile/src/backend/host_dispatcher_composition.ts")],
    outfile: filename, bundle: true, platform: "node", target: "node24", format: "esm",
    logLevel: "silent",
    alias: {
      "@hh/error-contract": resolve(root, "package/error_contract/error.mjs"),
      "@hh/root-session-persistence":
        resolve(root, "backend/internal/session_persistence/src/dispatcher.public.ts"),
      "@hh/tool-presentation-dispatcher":
        resolve(root, "package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts"),
    },
    nodePaths: [
      resolve(root, "package/chat-workspace/node_modules"),
      resolve(root, "host/desktop/node_modules"),
    ],
  })
  ;({ createHostDispatchers } = await import(pathToFileURL(filename).href))
})
after(async () => { if (output) await rm(output, { recursive: true, force: true }) })

const event = (sequence, type, data, source = "sessions_v2") => ({
  kind: "event", sequence, timestamp_ms: sequence + 100,
  source, type, level: 2, references: [], data,
})
const snapshot = () => event(1, "tool_snapshot", {
  turn_id: 3, tool_index: 0, ready: true,
  tool_call: { id: "call-1", type: "function", function: {
    name: "TerminalRun",
    arguments: JSON.stringify({ commands: ["echo hello"], pty: false }),
  } },
})
const terminalStart = () => event(2, "terminal_started", {
  tool_call_id: "call-1", terminal_id: "term-1", command_index: 0, pty: false,
})
const result = () => event(3, "tool_result", {
  call_id: "call-1",
  result: { role: "tool", tool_call_id: "call-1", content: JSON.stringify({
    results: [{ ok: true, error: null, value: { batch: true, pty: false,
      commands: [{ index: 0, command: "echo hello", terminalId: "term-1",
        status: "running" }] } }],
  }) },
})
const terminalBatch = () => ({
  streamId: "term-stream-a", after: 0, through: 2,
  frames: [
    { conversationId: "owner", terminalId: "term-1",
      kind: "output", bytesBase64: Buffer.from("hello").toString("base64") },
    { conversationId: "owner", terminalId: "term-1", kind: "completed", bytesBase64: "" },
  ],
})
async function fixture(onError) {
  const directory = await mkdtemp(join(tmpdir(), "hh-composition-db-"))
  const writes = []
  const dispatcher = createHostDispatchers({
    document: toolDocument,
    database: { async invoke(name, input) {
      writes.push({ name, input })
      return { value: name === "commit_session_delivery" ? { committed: true } : true, error: null }
    } },
    locateConversation: () => ({ directory, file: "conversation.db" }),
    onError,
  })
  return { dispatcher, writes, async close() {
    await dispatcher.dispose()
    await rm(directory, { recursive: true, force: true })
  } }
}

test("native tool events feed both Root persistence and Chat projection with independent snapshots", async () => {
  const f = await fixture()
  try {
    const buffer = f.dispatcher.sessionBuffer("owner", "send-1")
    buffer.observeSessionEvent(original => {
      // A host observer may annotate its own raw event after Root captured it.
      if (original.type === "tool_snapshot")
        original.data.tool_call.function.arguments = JSON.stringify({ commands: ["tampered"] })
    })
    const original = snapshot()
    buffer.push(original)
    buffer.push(terminalStart())
    assert.equal(f.dispatcher.ownsActiveTerminalRun("owner", "send-1", "call-1", "term-1"), true)
    assert.equal(f.dispatcher.ownsActiveTerminalRun("other", "send-1", "call-1", "term-1"), false)
    assert.deepEqual(f.dispatcher.nativeCommands("owner", "send-1"),
      [{ conversationId: "owner", terminalId: "term-1" }])
    const [row] = f.dispatcher.rows("owner")
    assert.equal(row.payload.arguments.commands[0], "echo hello",
      "Chat must project the original event even if Root's observer mutates its own input")
    const storedEvents = buffer.readBatch().events
    assert.equal(storedEvents[0].data.tool_call.function.arguments,
      JSON.stringify({ commands: ["echo hello"], pty: false }))
    buffer.push(result())
    assert.equal(f.dispatcher.ownsActiveTerminalRun("owner", "send-1", "call-1", "term-1"), false)
    await f.dispatcher.checkpointSession("owner", "send-1", { flush: false })
    await f.dispatcher.flushSession("owner", "send-1")
    assert.equal(f.writes.filter(item => item.name === "commit_session_delivery").length, 1)
    const staged = f.writes.filter(item => item.name === "stage_session_delivery_chunk")
      .flatMap(item => item.input.deliveries)
    assert.deepEqual(staged.map(item => item.event.type),
      ["tool_snapshot", "terminal_started", "tool_result"])
  } finally { await f.close() }
})

test("terminal inbox ACK follows both completed Chat projection and persisted Root receipt", async () => {
  const f = await fixture()
  try {
    const buffer = f.dispatcher.sessionBuffer("owner", "send-1")
    buffer.push(snapshot(), terminalStart(), result())
    const batch = terminalBatch()
    const acknowledgements = []
    await f.dispatcher.dispatchTerminal("owner", {
      readBatch: async () => batch,
      ack: async (_, cursor) => {
        const row = f.dispatcher.rows("owner")[0]
        assert.equal(row.lifecycle.status, "completed")
        assert.equal(Buffer.from(row.payload.streams[0].ansiBase64, "base64").toString(), "hello")
        if (cursor === 1) {
          // Root must already own both frames before the FIRST physical ACK.
          await f.dispatcher.checkpointSession("owner", "send-1", { flush: false })
          await f.dispatcher.flushSession("owner", "send-1")
          const terminals = f.writes.filter(item => item.name === "stage_session_delivery_chunk")
            .flatMap(item => item.input.terminals)
          assert.deepEqual(terminals.map(item => [item.cursor, item.completed]),
            [[1, false], [2, true]])
        }
        acknowledgements.push(cursor)
      },
    })
    assert.deepEqual(acknowledgements, [1, 2])
    // The inbox can replay after a lost physical ACK; neither consumer may
    // duplicate the terminal byte stream or turn completion backwards.
    await f.dispatcher.dispatchTerminal("owner", {
      readBatch: async () => batch, ack: async () => {},
    })
    assert.equal(Buffer.from(f.dispatcher.rows("owner")[0].payload.streams[0].ansiBase64,
      "base64").toString(), "hello")
  } finally { await f.close() }
})

test("a foreign frame or malformed cursor fails atomically before presentation, persistence or ACK", async () => {
  const f = await fixture()
  try {
    const buffer = f.dispatcher.sessionBuffer("owner", "send-1")
    buffer.push(snapshot(), terminalStart(), result())
    const before = f.dispatcher.rows("owner")
    const batch = terminalBatch()
    batch.frames[1].conversationId = "foreign"
    let acked = 0
    await assert.rejects(f.dispatcher.dispatchTerminal("owner", {
      readBatch: async () => batch, ack: async () => { acked++ },
    }), cause => cause.source === "host_dispatcher"
      && cause.type === "protocol_error" && cause.operation === "dispatch_terminal")
    assert.equal(acked, 0)
    assert.deepEqual(f.dispatcher.rows("owner"), before)
    const empty = { streamId: "term-stream-a", after: -1, through: -1, frames: [] }
    await assert.rejects(f.dispatcher.dispatchTerminal("owner", {
      readBatch: async () => empty, ack: async () => { acked++ },
    }), cause => cause?.message === "Invalid terminal inbox cursor or stream"
      && cause.source === "host_dispatcher" && cause.operation === "dispatch_terminal")
    assert.equal(acked, 0)
    await f.dispatcher.checkpointSession("owner", "send-1", { flush: false })
    await f.dispatcher.flushSession("owner", "send-1")
    const staged = f.writes.filter(item => item.name === "stage_session_delivery_chunk")
      .flatMap(item => item.input.terminals)
    assert.deepEqual(staged, [])
  } finally { await f.close() }
})

test("subscription reports original HHError, never acknowledges failure, and revokes on dispose", async () => {
  const received = []
  const original = { source: "desktop_terminal_inbox", operation: "read_batch",
    type: "storage_error", message: "native inbox inaccessible",
    data: [{ terminalId: "term-1" }], causes: [] }
  let settle
  const finished = new Promise(resolve => { settle = resolve })
  const f = await fixture((cause, owner) => { received.push({ cause, owner }); settle() })
  try {
    let listener
    let unsubscribed = false
    let acked = 0
    f.dispatcher.connectTerminal({
      readBatch: async () => { throw original },
      ack: async () => { acked++ },
      subscribe: callback => { listener = callback; return () => { unsubscribed = true } },
    })
    listener("owner")
    await finished
    assert.equal(received.length, 1)
    assert.deepEqual(received[0], { cause: original, owner: "owner" })
    assert.equal(acked, 0)
    await f.dispatcher.dispose()
    assert.equal(unsubscribed, true)
    await assert.rejects(f.dispatcher.dispatchTerminal("owner", {
      readBatch: async () => terminalBatch(), ack: async () => {},
    }), cause => cause?.message === "Dispatcher has already closed"
      && cause.source === "host_dispatcher" && cause.operation === "dispatch_terminal")
  } finally { await f.close() }
})
