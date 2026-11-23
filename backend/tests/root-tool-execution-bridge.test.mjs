import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { test } from "node:test"

const root = resolve(import.meta.dirname, "../..")
const { build } = createRequire(join(root, "host/desktop/package.json"))("esbuild")
const bundle = await build({
  entryPoints: [join(root, "backend/src/backend/root_tool_execution_bridge.ts")],
  bundle: true, write: false, format: "esm", platform: "node", target: "node24",
})
const { createRootToolExecutionBridge } = await import("data:text/javascript;base64,"
  + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

class FakeHub {
  inbox = []
  waiters = []
  replies = []
  closed = false
  async register(address) { assert.equal(address, "tool.execution"); return "native-inbox" }
  async receive(handle) {
    assert.equal(handle, "native-inbox")
    if (this.closed) throw Error("Hub closed")
    if (this.inbox.length) return this.inbox.shift()
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }) })
  }
  inject(packet) {
    const message = { kind: "data", payload: Buffer.from(JSON.stringify(packet)) }
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve(message)
    else this.inbox.push(message)
  }
  async send(address, bytes) {
    this.replies.push({ address, packet: JSON.parse(Buffer.from(bytes).toString("utf8")) })
    return "ack"
  }
  close() {
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter.reject(Error("Hub closed"))
  }
}
const event = { source: "tool_runtime", level: 2, type: "tool_batch_result",
  references: [{ type: "tool_call_id", value: "child" }], data: { status: "ok", nested: [1, 2] } }
const call = (id, content = "{}") => ({ id, type: "function",
  function: { name: "Read", arguments: content } })
const packet = (id, toolCall, turnId = "42", toolIndex = "1") => ({
  version: 1, id, operation: "execute", lane: "batch", call: toolCall,
  turn_id: turnId, tool_index: toolIndex,
})
async function until(condition, name, milliseconds = 1500) {
  const deadline = Date.now() + milliseconds
  while (!condition()) {
    if (Date.now() > deadline) throw Error(`${name} timed out`)
    await new Promise(resolve => setTimeout(resolve, 3))
  }
}
function fixture(callWorkspace) {
  const hubs = new Map()
  const bridge = createRootToolExecutionBridge({ nativeExecutable: "fake",
    ownHub: async endpoint => {
      assert.match(endpoint, /^\\\\\.\\pipe\\hh-session-tool-[0-9a-f-]+$/)
      const hub = new FakeHub(); hubs.set(endpoint, hub); return hub
    }, callWorkspace })
  const open = async (conversationId, sendId) => {
    const route = await bridge.start(conversationId, sendId)
    assert.deepEqual(Object.keys(route).sort(), ["address", "endpoint"],
      "Root constructs only its own IPC route, never echoes Chat policy")
    assert.equal(route.address, "tool.execution")
    assert.match(route.endpoint, /^\\\\\.\\pipe\\hh-session-tool-/)
    return hubs.get(route.endpoint)
  }
  return { bridge, open }
}

test("Root Hub routes concurrent Execute children and separate ACTIVE Sessions through five HTTP fields", async () => {
  const received = []
  const { bridge, open } = fixture(async (op, args) => {
    received.push({ op, args })
    if (op === "executor.tool_finish")
      return { version: 1, id: args.packet.id, operation: "finished",
        events: [], value: true, error: null }
    const original = args.packet.call
    return { version: 1, id: args.packet.id, operation: "executed", events: [event],
      value: { tool_call: original, result_message: {
        role: "tool", tool_call_id: original.id, content: `result-${args.conversationId}-${original.id}`,
      } }, error: null }
  })
  try {
    const a = await open("c1", "s1")
    const b = await open("c2", "s2")
    assert.notEqual(a, b)
    const one = packet("tool.reply.100.1", call("child-a", '{"x":1}'))
    const sibling = { ...packet("tool.reply.100.2", call("child-b", '{"x":2}')),
      lane: "isolated" }
    const other = packet("tool.reply.100.3", call("child-a", '{"x":3}'))
    a.inject(one); a.inject(sibling); b.inject(other)
    await until(() => a.replies.length === 2 && b.replies.length === 1, "native tool replies")
    assert.equal(received.length, 3)
    for (const request of received) {
      assert.equal(request.op, "executor.tool_dispatch")
      assert.equal(request.args.turnId, "42")
      assert.equal(request.args.toolIndex, "1")
      assert.equal(request.args.toolCallId, request.args.packet.call.id)
    }
    const [first, second] = a.replies.map(item => item.packet)
    assert.deepEqual([first.id, second.id].sort(), [one.id, sibling.id].sort())
    for (const reply of [...a.replies, ...b.replies]) {
      assert.equal(reply.address, reply.packet.id)
      assert.deepEqual(reply.packet.events, [event], "original native event payload survives Root")
      assert.equal(reply.packet.value.tool_call.id, reply.packet.value.result_message.tool_call_id)
      assert.equal(reply.packet.error, null)
    }
    a.inject({ version: 1, id: "tool.reply.100.4", operation: "finish", lane: "ordinary" })
    await until(() => a.replies.length === 3, "native finish reply")
    assert.equal(received.at(-1).op, "executor.tool_finish")
  } finally { await bridge.close() }
})


test("a duplicate Route startup cannot close the Hub owned by the winning Send", async () => {
  const registering = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  const first = new FakeHub()
  const second = new FakeHub()
  second.register = async () => {
    registering.resolve()
    await waiting.promise
    return "native-inbox"
  }
  const candidates = [first, second]
  const bridge = createRootToolExecutionBridge({
    nativeExecutable: "fake",
    ownHub: async () => candidates.shift(),
    callWorkspace: async (_op, { packet: original }) => ({
      version: 1, id: original.id, operation: "executed", events: [],
      value: { tool_call: original.call, result_message: {
        role: "tool", tool_call_id: original.call.id, content: "ok",
      } }, error: null,
    }),
  })
  try {
    const winner = bridge.start("conversation", "send")
    const loser = bridge.start("conversation", "send")
    const rejected = assert.rejects(loser, error => error.operation === "tool_dispatch_start")
    await registering.promise
    await winner
    waiting.resolve()
    await rejected
    assert.equal(second.closed, true)
    assert.equal(first.closed, false)
    first.inject(packet("tool.reply.121.1", call("winning-call")))
    await until(() => first.replies.length === 1, "winning Session reply")
    assert.equal(first.replies[0].packet.value.result_message.content, "ok")
  } finally { await bridge.close() }
})

test("Root Hub rejects changed Chat call identity and never forwards a synthetic tool_result event", async () => {
  const failures = ["changed-call", "synthetic-event"]
  for (const mode of failures) {
    const { bridge, open } = fixture(async (_operation, args) => {
      const response = { version: 1, id: args.packet.id, operation: "executed",
        events: mode === "synthetic-event" ? [{ ...event, type: "tool_result" }] : [],
        value: { tool_call: mode === "changed-call" ? call("forged") : args.packet.call,
          result_message: { role: "tool", tool_call_id: args.packet.call.id, content: "ok" } },
        error: null }
      return response
    })
    try {
      const hub = await open("one", mode)
      hub.inject(packet("tool.reply.111.1", call("legitimate")))
      await until(() => hub.replies.length === 1, "rejected native call")
      const response = hub.replies[0].packet
      assert.equal(response.error?.source, "backend")
      assert.ok(["protocol_error", "validation_error"].includes(response.error?.type))
      assert.equal(response.value, null)
      assert.deepEqual(Object.keys(response.error).sort(),
        ["source", "operation", "type", "message", "data", "causes"].sort())
      assert.deepEqual(response.events, [])
    } finally { await bridge.close() }
  }
})

test("Root forwards original progress immediately, ACKs offset retries, and omits duplicates from final packet", async () => {
  const deferred = Promise.withResolvers()
  let observed
  const { bridge, open } = fixture(async (op, args) => {
    assert.equal(op, "executor.tool_dispatch")
    observed = args
    return deferred.promise
  })
  const child = call("child", '{"command":"inspect"}')
  const original = packet("tool.reply.260.7", child)
  const secondEvent = { ...event, type: "tool_output_delta", data: { text: "partial" } }
  const route = { conversationId: "conversation", sendId: "send",
    turnId: "42", toolIndex: "1", toolCallId: "child", requestId: original.id }
  try {
    const hub = await open("conversation", "send")
    hub.inject(original)
    await until(() => !!observed, "Chat HTTP dispatch")
    assert.deepEqual(observed.packet, original)
    assert.equal(await bridge.progress({ ...route, offset: 0, events: [event] }), true)
    assert.equal(hub.replies.length, 1)
    assert.equal(hub.replies[0].packet.operation, "event")
    assert.deepEqual(hub.replies[0].packet.events, [event])
    assert.equal(await bridge.progress({ ...route, offset: 0, events: [event] }), true)
    assert.equal(hub.replies.length, 1, "an identical HTTP retry must not republish native progress")
    assert.equal(await bridge.progress({ ...route, offset: 1, events: [secondEvent] }), true)
    assert.deepEqual(hub.replies[1].packet.events, [secondEvent])
    await assert.rejects(bridge.progress({ ...route, turnId: "99", offset: 2, events: [] }),
      { message: /does not belong/ })
    deferred.resolve({ version: 1, id: original.id, operation: "executed",
      events: [event, secondEvent], value: { tool_call: child,
        result_message: { role: "tool", tool_call_id: child.id, content: "final" } }, error: null })
    await until(() => hub.replies.length === 3, "native final reply")
    assert.equal(hub.replies[2].packet.operation, "executed")
    assert.deepEqual(hub.replies[2].packet.events, [],
      "final response must omit the original events already delivered incrementally")
    assert.equal(hub.replies[2].packet.value.result_message.content, "final")
  } finally { await bridge.close() }
})
