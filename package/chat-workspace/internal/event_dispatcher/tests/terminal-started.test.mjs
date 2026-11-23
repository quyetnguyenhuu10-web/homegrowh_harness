import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile } from "node:fs/promises"
import { createToolEventDispatcher } from "../dist/dispatcher.public.js"

const document = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const sessionEvent = (sequence, type, data) => ({
  kind: "event", sequence, timestamp_ms: sequence + 100,
  source: "sessions_v2", level: 2, type, references: [], data,
})
const snapshot = (sequence, id, name, args) => sessionEvent(sequence, "tool_snapshot", {
  turn_id: 1, tool_index: 0, ready: true,
  tool_call: { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
})
const result = (sequence, id, value) => sessionEvent(sequence, "tool_result", {
  call_id: id,
  result: { role: "tool", tool_call_id: id,
    content: JSON.stringify({ results: [{ ok: true, value, error: null }] }) },
})
function fixture() {
  const errors = []
  const dispatcher = createToolEventDispatcher({
    document, autoDispatch: false,
    locateConversation: conversationId => ({ directory: conversationId, file: "conversation.db" }),
    database: { async invoke() { throw Error("No DB required for in-flight RAM projection") } },
    onError: error => errors.push(error),
  })
  return { dispatcher, errors }
}

test("native terminal_started exposes one PTY=false TerminalRun before tool_result", async () => {
  const { dispatcher, errors } = fixture()
  try {
    const events = dispatcher.sessionBuffer("owner", "send-a")
    events.push(snapshot(1, "tool-a", "TerminalRun", { command: "long-command", pty: false }))
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-a", "tool-a", "term-a"), false)
    events.push(sessionEvent(2, "terminal_started", {
      tool_call_id: "tool-a", terminal_id: "term-a", pty: false,
    }))
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-a", "tool-a", "term-a"), true)
    assert.equal(dispatcher.ownsActiveTerminalRun("other", "send-a", "tool-a", "term-a"), false)
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-b", "tool-a", "term-a"), false)
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-a", "tool-b", "term-a"), false)
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-a", "tool-a", "term-b"), false)
    assert.deepEqual(dispatcher.nativeCommands("owner", "send-a"), [
      { conversationId: "owner", terminalId: "term-a" },
    ])
    const [row] = dispatcher.rows("owner")
    assert.equal(row.sendId, "send-a")
    assert.equal(row.lifecycle.status, "running")
    assert.equal(row.payload.result.terminalId, "term-a")
    assert.equal(row.payload.result.pty, false)
    assert.equal(row.payload.earlyFinishPendingResult, true,
      "native preview must not look like a delivered model tool result")
    assert.deepEqual(row.payload.nativeCommands, [
      { conversationId: "owner", terminalId: "term-a", startedAtMs: 102 },
    ])
    assert.equal(row.payload.rawResult, undefined)
    events.push(result(3, "tool-a", { terminalId: "term-a", status: "running" }))
    // Once model tool_result exists, a later process stop can no longer be
    // reported back through that same tool result.
    assert.equal(dispatcher.rows("owner")[0].payload.earlyFinishPendingResult, undefined)
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-a", "tool-a", "term-a"), false)
    await dispatcher.dispatchTerminal("owner", {
      readBatch: async () => ({ streamId: "live", after: 0, through: 1,
        frames: [{ conversationId: "owner", terminalId: "term-a",
          kind: "completed", bytesBase64: "" }] }),
      ack: async () => {},
    })
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-a", "tool-a", "term-a"), false)
    assert.deepEqual(errors, [])
  } finally { await dispatcher.dispose() }
})

test("native terminal_started cannot mark PTY=true or non-TerminalRun as a stoppable pipe", async () => {
  const { dispatcher, errors } = fixture()
  try {
    const events = dispatcher.sessionBuffer("owner", "send-a")
    events.push(snapshot(1, "pty-tool", "TerminalRun", { command: "pty-command", pty: true }))
    events.push(snapshot(2, "read-tool", "read", { path: "file.txt" }))
    events.push(sessionEvent(3, "terminal_started", {
      tool_call_id: "pty-tool", terminal_id: "term-pty", pty: true,
    }), sessionEvent(4, "terminal_started", {
      tool_call_id: "read-tool", terminal_id: "term-read", pty: false,
    }))
    assert.deepEqual(dispatcher.nativeCommands("owner", "send-a"), [])
    assert.equal(errors.filter(error => error.message === "Malformed native terminal start identity").length, 1)
    assert.equal(errors.filter(error => error.message === "Terminal start has no active TerminalRun snapshot").length, 1)
  } finally { await dispatcher.dispose() }
})

test("batch start keeps original command indexes when an earlier process failed to start", async () => {
  const { dispatcher, errors } = fixture()
  try {
    const events = dispatcher.sessionBuffer("owner", "send-batch")
    events.push(snapshot(1, "batch-tool", "TerminalRun", {
      commands: ["invalid.exe", "long-command"], pty: false,
    }))
    events.push(sessionEvent(2, "terminal_started", {
      tool_call_id: "batch-tool", terminal_id: "term-second", command_index: 1, pty: false,
    }))
    const [row] = dispatcher.rows("owner")
    assert.deepEqual(row.payload.nativeCommands, [
      null, { conversationId: "owner", terminalId: "term-second", index: 1, startedAtMs: 102 },
    ])
    assert.equal(row.lifecycle.status, "running")
    assert.equal(row.payload.result.pty, false)
    assert.equal(row.payload.result.batch, true)
    assert.equal(row.payload.earlyFinishPendingResult, true)
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-batch", "batch-tool", "term-second"), true)
    assert.deepEqual(errors, [])
  } finally { await dispatcher.dispose() }
})

test("native PTY=false proof covers reused terminal even when initial arguments do not specify PTY", async () => {
  const { dispatcher, errors } = fixture()
  try {
    const events = dispatcher.sessionBuffer("owner", "send-reuse")
    events.push(snapshot(1, "reuse-tool", "TerminalRun", {
      commands: ["long-command"], terminalId: "term-existing",
    }))
    events.push(sessionEvent(2, "terminal_started", {
      tool_call_id: "reuse-tool", terminal_id: "term-existing",
      command_index: 0, pty: false,
    }))
    const [row] = dispatcher.rows("owner")
    assert.equal(row.payload.result.pty, false)
    assert.equal(dispatcher.ownsActiveTerminalRun("owner", "send-reuse", "reuse-tool", "term-existing"), true)
    assert.deepEqual(errors, [])
  } finally { await dispatcher.dispose() }
})

test("native completion preserves stopped_by_user, userMessage and partial stdout in the original result", async () => {
  const { dispatcher, errors } = fixture()
  try {
    const events = dispatcher.sessionBuffer("owner", "send-stopped")
    events.push(snapshot(1, "stop-tool", "TerminalRun", { commands: ["long-command"], pty: false }))
    events.push(sessionEvent(2, "terminal_started", {
      tool_call_id: "stop-tool", terminal_id: "term-stopped", command_index: 0, pty: false,
    }))
    const command = { index: 0, terminalId: "term-stopped", command: "long-command",
      status: "stopped_by_user", running: false, stdout: "PARTIAL_OUTPUT",
      stderr: "", userMessage: "Stop here", exitCode: null }
    events.push(result(3, "stop-tool", { batch: true, terminalId: "term-stopped",
      commands: [command], status: "completed", pty: false }))
    await dispatcher.dispatchTerminal("owner", {
      readBatch: async () => ({ streamId: "stopped-stream", after: 0, through: 1,
        frames: [{ conversationId: "owner", terminalId: "term-stopped",
          kind: "completed", bytesBase64: "" }] }),
      ack: async () => {},
    })
    const [row] = dispatcher.rows("owner")
    assert.equal(row.lifecycle.status, "completed")
    assert.equal(row.payload.result.commands[0].status, "stopped_by_user")
    assert.equal(row.payload.result.commands[0].userMessage, "Stop here")
    assert.equal(row.payload.result.commands[0].stdout, "PARTIAL_OUTPUT")
    assert.equal(row.payload.result.commands[0].exitCode, null)
    assert.deepEqual(errors, [])
  } finally { await dispatcher.dispose() }
})
