import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile } from "node:fs/promises"
import { createToolPresentationDispatcher, toolRowId } from "../dist/dispatcher.public.js"

const document = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const nativeEvent = (sequence, type, data, source = "sessions_v2") => ({
  kind: "event", sequence, timestamp_ms: 100 + sequence,
  source, type, level: 2, data, references: [],
})
const snapshot = (sequence, id, name, args) => nativeEvent(sequence, "tool_snapshot", {
  turn_id: 3, tool_index: 0, ready: true,
  tool_call: { id, type: "function",
    function: { name, arguments: JSON.stringify(args) } },
})
const result = (sequence, id, value) => nativeEvent(sequence, "tool_result", {
  call_id: id, result: {
    role: "tool", tool_call_id: id,
    content: JSON.stringify({ results: [{ ok: true, value, error: null }] }),
  },
})

test("Chat owns the ready/result projection with a stable row identity and no storage port", async () => {
  const errors = []
  const published = []
  const rendered = new Map()
  const dispatcher = createToolPresentationDispatcher({
    document,
    ui: { bufferFor: () => ({
      snapshot: () => [...rendered.values()],
      update: (id, row) => rendered.set(id, row),
    }), onToolReady: (_owner, row) => {
      published.push(row)
      rendered.set(row.id, row)
    } },
    onError: cause => errors.push(cause),
  })
  try {
    const queue = dispatcher.sessionBuffer("chat-a", "send-a")
    assert.equal(queue.push(snapshot(1, "call-a", "read", { filePath: "a.ts" })), 1)
    assert.equal(queue.push(result(2, "call-a", { output: "hello" })), 1)
    assert.equal(queue.push(result(2, "call-a", { output: "hello" })), 0,
      "SSE replay must not duplicate the native tool result")
    assert.equal(published.length, 1)
    assert.equal(rendered.size, 1)
    const [row] = dispatcher.rows("chat-a")
    assert.equal(row.id, toolRowId("chat-a", "send-a", "3", "call-a"))
    assert.equal(row.lifecycle.status, "completed")
    assert.deepEqual(await dispatcher.restore("chat-a"), [row])
    row.payload.result = { changed: true }
    assert.notDeepEqual(dispatcher.rows("chat-a")[0].payload.result, { changed: true },
      "Public rows must be detached from live projection RAM")
    assert.deepEqual(errors, [])
  } finally { await dispatcher.dispose() }
})

test("replay restore accepts caller-owned event/terminal history without reading SQLite", async () => {
  const dispatcher = createToolPresentationDispatcher({ document })
  try {
    const events = [
      { sendId: "send-a", event: snapshot(1, "call-b", "TerminalRun",
        { commands: ["echo hi"], pty: false }) },
      { sendId: "send-a", event: result(2, "call-b", { batch: true, pty: false,
        commands: [{ terminalId: "term-b", index: 0, status: "running" }] }) },
    ]
    const rows = await dispatcher.restore("chat-a", {
      events, terminals: [{ terminalId: "term-b",
        ansiBase64: Buffer.from("hi").toString("base64"), completed: true }],
    })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].lifecycle.status, "completed")
    assert.equal(rows[0].payload.streams[0].completed, true)
    assert.equal(Buffer.from(rows[0].payload.streams[0].ansiBase64, "base64").toString(), "hi")
    assert.deepEqual(dispatcher.nativeCommands("chat-a", "send-a"),
      [{ conversationId: "chat-a", terminalId: "term-b" }])
    const replay = dispatcher.sessionBuffer("chat-a", "send-a")
    assert.equal(replay.push(events[0].event, events[1].event), 0,
      "Live SSE replay after history hydration must not duplicate restored native events")
    assert.equal(dispatcher.rows("chat-a").length, 1)
  } finally { await dispatcher.dispose() }
})

test("terminal inbox combines independently encoded chunks and ACKs only valid owner frames", async () => {
  const dispatcher = createToolPresentationDispatcher({ document })
  try {
    const queue = dispatcher.sessionBuffer("chat-a", "send-a")
    queue.push(snapshot(1, "call-t", "TerminalRun", { commands: ["echo"], pty: false }))
    queue.push(nativeEvent(2, "terminal_started", {
      tool_call_id: "call-t", terminal_id: "term-t", command_index: 0, pty: false,
    }))
    queue.push(result(3, "call-t", { batch: true, pty: false, commands: [{
      index: 0, terminalId: "term-t", command: "echo", status: "running",
    }] }))
    const output = Buffer.from("€")
    const frames = [
      { conversationId: "chat-a", terminalId: "term-t", kind: "output",
        bytesBase64: output.subarray(0, 2).toString("base64") },
      { conversationId: "chat-a", terminalId: "term-t", kind: "completed",
        bytesBase64: output.subarray(2).toString("base64") },
    ]
    const acked = []
    const inbox = {
      readBatch: async () => ({ streamId: "stream-a", after: 0, through: 2, frames }),
      ack: async (_owner, cursor) => { acked.push(cursor) },
    }
    await dispatcher.dispatchTerminal("chat-a", inbox)
    await dispatcher.dispatchTerminal("chat-a", inbox)
    assert.deepEqual(acked, [1, 2, 1, 2])
    const [row] = dispatcher.rows("chat-a")
    assert.equal(row.lifecycle.status, "completed")
    assert.equal(Buffer.from(row.payload.streams[0].ansiBase64, "base64").toString(), "€")
    assert.equal(row.payload.streams[0].completed, true)
    assert.deepEqual(dispatcher.rows("another-chat"), [])
    await assert.rejects(() => dispatcher.dispatchTerminal("chat-a", {
      readBatch: async () => ({ streamId: "stream-other", after: 0, through: 1,
        frames: [{ ...frames[0], conversationId: "another-chat" }] }),
      ack: async () => { throw Error("invalid frame must never be ACKed") },
    }), cause => cause.message === "PTY frame belongs to another conversation")
  } finally { await dispatcher.dispose() }
})

test("failed user-message state is scoped to the owning Chat Send", async () => {
  const dispatcher = createToolPresentationDispatcher({ document })
  try {
    const a = dispatcher.sessionBuffer("owner", "send-1")
    const original = nativeEvent(1, "user_message", {
      input_id: "input-a", content: "draft",
    }, "host_desktop")
    a.push(original)
    assert.equal(a.markFailedUserMessage("input-a"), true)
    assert.equal(original.data.user_message_failed, true)
    assert.equal(original.data.user_message_failure_stage, "before_request")
    assert.equal(a.markFailedUserMessage("unrelated"), false)
    assert.equal(dispatcher.sessionBuffer("owner", "send-2")
      .markFailedUserMessage("input-a"), false)
  } finally { await dispatcher.dispose() }
})
