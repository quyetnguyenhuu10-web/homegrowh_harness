import assert from "node:assert/strict"
import { test } from "node:test"
import { createWorkspaceHttpRpc } from "../src/backend/workspace_http_rpc.public.ts"

const six = (message, operation = "read") => ({
  source: "workspace", operation, type: "state_error", message, data: [], causes: [],
})
const capabilities = {
  bootstrap: { initialConversationId: "chat_1" },
  modelInvoke: async (name, input) => ({ value: { name, input }, error: null }),
  databaseInvoke: async (name, input, conversationId) =>
    ({ value: { name, input, conversationId }, error: null }),
  rootRequest: async input => ({ received: input }),
}

test("HTTP bridge starts without a Chat process, accepts a client poll before bootstrap", async () => {
  const bridge = createWorkspaceHttpRpc()
  try {
    const pending = bridge.handle({ type: "poll" })
    const boot = bridge.bootstrapRoot(capabilities)
    const command = await pending
    assert.equal(command.op, "workspace.bootstrap")
    assert.deepEqual(command.args, capabilities.bootstrap)
    await bridge.handle({ type: "reply", id: command.id,
      value: { dbPath: "C:/db/workspace.sqlite", links: [] }, error: null })
    await boot
    assert.deepEqual(bridge.bootstrap, { dbPath: "C:/db/workspace.sqlite", links: [] })
    // Root now exposes no model selection or permission owner. Workspace
    // prepares the native model config before trusted Session admission.
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.model.invoke",
      args: { name: "list_models", input: { runtime_config_path: "C:/runtime.toml" } } }),
    { operation: "workspace_http" })
  } finally { await bridge.close() }
})

test("HTTP RPC retains concurrent operation IDs, ordered events and original errors", async () => {
  const bridge = createWorkspaceHttpRpc()
  try {
    const boot = bridge.bootstrapRoot(capabilities)
    const command = await bridge.handle({ type: "poll" })
    await bridge.handle({ type: "reply", id: command.id, value: {}, error: null })
    await boot
    const seen = []
    bridge.onEvent((name, payload) => seen.push({ name, payload }))
    const first = bridge.call("repository.readAccess", { id: "a" })
    const second = bridge.call("repository.readAccess", { id: "b" })
    const x = await bridge.handle({ type: "poll" })
    const y = await bridge.handle({ type: "poll" })
    assert.notEqual(x.id, y.id)
    await bridge.handle({ type: "event", name: "presentation.render", payload: { cursor: "9" } })
    const nativeError = six("The process cannot access the file")
    await bridge.handle({ type: "reply", id: y.id, value: null, error: nativeError })
    await bridge.handle({ type: "reply", id: x.id, value: { selected: "none" }, error: null })
    assert.deepEqual(await first, { selected: "none" })
    await assert.rejects(second, cause => assert.deepEqual(cause, nativeError) === undefined)
    assert.deepEqual(seen, [{ name: "presentation.render", payload: { cursor: "9" } }])
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.model.invoke",
      args: { name: "arbitrary", input: {} } }), { operation: "workspace_http" })
  } finally { await bridge.close() }
})

test("Root DB reverse RPC uses identity only and rejects Chat-supplied physical paths", async () => {
  const bridge = createWorkspaceHttpRpc()
  const accepted = []
  try {
    const boot = bridge.bootstrapRoot({ ...capabilities,
      databaseInvoke: async (name, input, conversationId) => {
        accepted.push({ name, input, conversationId })
        return { value: "root-owned", error: null }
      } })
    const command = await bridge.handle({ type: "poll" })
    await bridge.handle({ type: "reply", id: command.id, value: {}, error: null })
    await boot
    const args = { conversationId: "chat_1", name: "stage_session_delivery_chunk",
      input: { session_id: "send_1", chunk_index: 0, deliveries: [], terminals: [] } }
    assert.deepEqual(await bridge.handle({ type: "reverse", op: "root.database.invoke", args }),
      { value: "root-owned", error: null })
    assert.deepEqual(accepted, [{ ...args, input: args.input }])
    for (const invalid of [
      { ...args, conversationId: "../escape" },
      { ...args, input: { ...args.input, directory: "D:/root/c1" } },
      { ...args, input: { ...args.input, file: "another.db" } },
      { ...args, input: { ...args.input, protocol_registry_path: "D:/chat/protocol.json" } },
      { ...args, directory: "D:/root" },
      { name: args.name, input: args.input },
    ])
      await assert.rejects(bridge.handle({ type: "reverse", op: "root.database.invoke",
        args: invalid }), { operation: "workspace_http" })
    assert.equal(accepted.length, 1)
  } finally { await bridge.close() }
})

test("closing the bridge wakes pollers and rejects pending Root calls", async () => {
  const bridge = createWorkspaceHttpRpc()
  const poll = bridge.handle({ type: "poll" })
  const pending = bridge.call("repository.snapshot")
  // The pending poll receives the command; the command has no reply yet.
  assert.equal((await poll).op, "repository.snapshot")
  await bridge.close()
  await assert.rejects(pending, { operation: "workspace_http" })
  await assert.rejects(bridge.handle({ type: "poll" }), { operation: "workspace_http" })
})

test("trusted Chat reverse native progress reaches only the Root pending-route capability", async () => {
  const bridge = createWorkspaceHttpRpc()
  const seen = []
  try {
    const boot = bridge.bootstrapRoot({ ...capabilities,
      toolProgress: async args => { seen.push(args); return true } })
    const command = await bridge.handle({ type: "poll" })
    await bridge.handle({ type: "reply", id: command.id, value: {}, error: null })
    await boot
    const event = { source: "tool_runtime", level: 2, type: "terminal_output",
      references: [], data: { text: "partial" } }
    const routed = { conversationId: "c", sendId: "s", turnId: "4", toolIndex: "0",
      toolCallId: "provider-id", requestId: "tool.reply.1.1", offset: 0, events: [event] }
    assert.equal(await bridge.handle({ type: "reverse", op: "root.tool.progress", args: routed }), true)
    assert.deepEqual(seen, [routed])
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.tool.progress",
      args: { ...routed, requestId: 7 } }), { operation: "workspace_http" })
    assert.deepEqual(seen, [routed], "invalid untrusted routing cannot reach Root Session")
  } finally { await bridge.close() }
})

test("Chat posts native tool results to Root without a reverse tool dispatch", async () => {
  const bridge = createWorkspaceHttpRpc()
  const seen = []
  try {
    const boot = bridge.bootstrapRoot({ ...capabilities,
      toolResult: args => { seen.push(args); return true },
    })
    const command = await bridge.handle({ type: "poll" })
    await bridge.handle({ type: "reply", id: command.id, value: {}, error: null })
    await boot
    const args = { requestId: "550e8400-e29b-41d4-a716-446655440000",
      conversationId: "c1", sendId: "s1", operation: "executor.tool_dispatch",
      turnId: "3", toolIndex: "0", toolCallId: "tool-1",
      packet: { version: 1, id: "tool.reply.123.1", operation: "executed",
        events: [], value: { tool_call: {}, result_message: {} }, error: null } }
    assert.equal(await bridge.handle({ type: "reverse", op: "root.tool.result", args }), true)
    assert.deepEqual(seen, [args])
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.tool.result",
      args: { ...args, packet: null } }), { operation: "workspace_http" })
    for (const field of ["turnId", "toolIndex", "toolCallId"]) {
      const missing = { ...args }
      delete missing[field]
      await assert.rejects(bridge.handle({ type: "reverse", op: "root.tool.result",
        args: missing }), { operation: "workspace_http" })
    }
    assert.equal(seen.length, 1)
  } finally { await bridge.close() }
})
