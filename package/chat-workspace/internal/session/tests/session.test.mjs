import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionApi } from "../dist/session.public.js"
import { bindCosEndpoint } from "../dist/session.cos_endpoint.js"

const roots = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hh-desktop-session-"))
  roots.push(root)
  const workspace_path = join(root, "workspace")
  const conversation_db_directory = join(root, "db")
  await mkdir(workspace_path)
  const runtime_config_path = join(root, "runtimev2.toml")
  const protocol_registry_path = join(root, "model_protocol.json")
  await writeFile(runtime_config_path, "")
  await writeFile(protocol_registry_path, "{}")
  return {
    workspace_path, conversation_db_directory, runtime_config_path, protocol_registry_path,
    // The Backend builds current directly from the UI ChatInput request.
    // Prior model history is provided only by the DB normalized-history API.
    session_current: { provider: "openai", model_id: "model-A",
      messages: [{ role: "user", content: "User says hi" }] },
    acquire_access: async ({ selected_access }) => ({
      network_access: selected_access.network_access,
      close: async () => {},
    }),
    access_options: [
      { id: "none", filesystem_access: "read_write", network_access: "none" },
      { id: "internet_client", filesystem_access: "read_write", network_access: "internet_client" },
    ],
  }
}

async function conversation(options, id, access = "none") {
  const directory = join(options.conversation_db_directory, "workspace", id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "repo.json"), JSON.stringify({
    conversation_id: id,
    repository: {
      path: options.workspace_path, access, filesystem_access: "read_write",
      network_access: access,
    },
  }))
}

function payload(id = "convA", access = "none", reasoning = "high") {
  return {
    type: "send", id: "input-1", text: "User says hi", conversation_id: id,
    items: {
      model_id: "model-A", access,
      ...(reasoning === undefined ? {} : { reasoning_effort: reasoning }),
    },
  }
}

/** Per-owner native Session plugin simulator. Exactly the service Result
 * protocol, with stream_event blocking independently of command invocations.
 */
function registryFixture({ failing = null, slow = false, processError = null,
  cleanupError = null, closeError = null, workspaceRequest = null, todoWrite = null, extensionCall = null,
  modelId = "model-A", modelUrl = "https://example.test/v1/responses",
  reasoningEfforts = ["low", "high"], intervention = false, databaseUnavailable = null } = {}) {
  const calls = []
  const contexts = new Map()
  const createContext = (owner) => {
    const existing = contexts.get(owner)
    if (existing) return existing
    const runtimeId = BigInt(contexts.size + 1)
    const context = { owner, runtimeId, sequence: 0n, frames: [], waiting: null, finished: false,
      enqueued: [] }
    contexts.set(owner, context)
    return context
  }
  const byId = new Map()
  const emit = (context, source, type, data = {}, references = []) => {
    const item = {
      kind: type === "command_finished" ? "command_finished" : "event",
      sequence: ++context.sequence, timestamp_ms: 100n + context.sequence,
      source, level: 2, type, references: [{ type: "conversation_id", value: context.owner }, ...references],
      data,
    }
    context.frames.push(item)
    if (context.waiting) {
      context.waiting()
      context.waiting = null
    }
  }
  const success = (value) => ({ error: null, value })
  const fail = (name) => ({ value: null, error: {
    source: "mock_plugin", operation: name, type: "state_error",
    message: "Mock injected failure", data: [], causes: [],
  } })
  const session = {
    async invoke(name, args) {
      calls.push({ capability: "session.runtime", name, args })
      if (failing === name) return fail(name)
      if (name === "build_session_config") {
        return success({
          model: { id: args.model_id, url: modelUrl,
            credential_signature: "signature" },
          conversation: { history: args.history, current: args.session_current,
            compaction_prompt: "compact" },
          runtime: { workspace_path: args.workspace_path, runtime_path: args.runtime_config_path,
            session_timeout_ms: 30 },
          protocol: { registry_path: "/fake/protocol" },
          tools: { definitions: [], result_timeout_ms: 100 },
          context: { limit_tokens: 1000, compact_threshold_tokens: 700 },
        })
      }
      if (name === "open_persistent_runtime") {
        const context = createContext(args.terminal_owner_id)
        byId.set(context.runtimeId.toString(), context)
        emit(context, "session_runtime", "ready", { protocol_version: 3 })
        return success({ runtime_id: context.runtimeId, next_command_id: 1n })
      }
      if (name === "parse_event") return success(args.raw)
      const context = byId.get(String(args.runtime_id))
      if (!context) return fail("unknown_runtime")
      if (context.crashed) return { value: null,
        error: structuredClone(name === "close" && closeError ? closeError
          : name === "close_runtime" && cleanupError ? cleanupError : processError) }
      if (name === "stream_event") {
        while (!context.frames.length && !context.finished)
          await new Promise(done => { context.waiting = done })
        if (context.crashed) return { value: null, error: structuredClone(processError) }
        return success(context.frames.shift() ?? null)
      }
      if (name === "release_persistent_runtime") {
        context.finished = true
        return success({ released: true, runtime_id: context.runtimeId })
      }
      if (name === "close_runtime") {
        context.finished = true
        if (context.waiting) context.waiting()
        return success(null)
      }
      if (name === "cancel_session") {
        emit(context, "sessions_v2", "cancel_finished", { command_id: args.command_id })
        emit(context, "session_runtime", "command_finished", { command_id: args.command_id })
        return success({ command_id: args.command_id, submitted: true })
      }
      if (name === "enqueue_user_message") {
        context.enqueued.push({ input_id: args.input_id, content: args.content })
        emit(context, "session_runtime", "command_finished", { command_id: args.command_id })
        // Native emits its live Session state, not "completed"; CBOR may
        // represent queue_depth as uint64 bigint. Both are authoritative.
        return success({ command_id: args.command_id, state: "request", result: {
          input_id: args.input_id, status: "queued", queue_depth: BigInt(context.enqueued.length),
        } })
      }
      const result = { command_id: args.command_id, state: "completed", result: null }
      if (name === "runtime_terminals") result.result = []
      if (name === "set_runtime_context") context.runtimeContext = args.runtime_context
      if (name === "register_session") {
        context.requests = 0
        context.config = args.config
        emit(context, "session_runtime", "command_finished",
          { command: name, command_id: args.command_id, state: "completed" })
      }
      if (name === "declare_request") {
        emit(context, "sessions_v2", "request_start", { turn_id: 1n })
        emit(context, "session_runtime", "command_finished",
          { command: name, command_id: args.command_id, state: "completed" })
      }
      if (name === "start_request") {
        context.requests++
        if (intervention && context.requests === 2) {
          for (const message of context.enqueued) emit(context, "sessions_v2", "user_message_request_accepted",
            { input_id: message.input_id, turn_id: 2n }, [{ type: "input_id", value: message.input_id }])
          context.enqueued.length = 0
        }
        emit(context, "provider", "started", { phase: "request" })
        emit(context, "provider", "data", { response: "reasoning", raw: "thought" })
        emit(context, "provider", "data", { response: "content", raw: "Hello" })
        emit(context, "sessions_v2", "tool_snapshot", { tool_index: 0, ready: false })
        emit(context, "sessions_v2", "tool_ready", { tool_index: 0 })
      }
      if (name === "request_status") result.result = {
        turn_id: 1n, model_finished: true, tools_seen: 1n, tools_completed: 0n,
        next_tool: { tool_index: 0n, ready: true,
          ...(workspaceRequest !== null ? { tool_call: {
            id: "workspace-tool-1", type: "function", function: {
              name: "RequestWorkspaceAccess", arguments: JSON.stringify(workspaceRequest),
            },
          } } : extensionCall !== null ? { tool_call: {
            id: "extension-tool-1", type: "function", function: {
              name: extensionCall.name, arguments: extensionCall.arguments,
            },
          } } : {}),
        },
      }
      if (name === "request_status" && intervention) result.result = {
        turn_id: BigInt(context.requests), model_finished: true,
        tools_seen: 0n, tools_completed: 0n, next_tool: null,
      }
      if (name === "request_status" && todoWrite !== null) result.result = context.requests === 1 ? {
        turn_id: 1n, model_finished: true, tools_seen: 1n, tools_completed: 0n,
        next_tool: { tool_index: 0n, ready: true, tool_call: { id: "todo-write-1", type: "function",
          function: { name: "todowrite", arguments: JSON.stringify({ todos: todoWrite }) } } },
      } : { turn_id: 2n, model_finished: true, tools_seen: 0n, tools_completed: 0n, next_tool: null }
      if (name === "approve_tool") {
        if (processError) {
          context.crashed = true
          context.finished = true
          context.frames = []
          context.waiting?.()
          return { value: null, error: structuredClone(processError) }
        }
        if (todoWrite === null) emit(context, "sessions_v2", "tool_result", { tool_index: 0 })
        else setTimeout(() => emit(context, "sessions_v2", "tool_result", {
          call_id: "todo-write-1", result: { role: "tool", tool_call_id: "todo-write-1",
            content: JSON.stringify({ results: [{ ok: true, error: null,
              value: { metadata: { todos: todoWrite } } }] }) },
        }), 10) // Full result handoff intentionally lags approve_tool acknowledgement.
        result.result = {
          turn_id: 1n, model_finished: true, tools_seen: 1n,
          tools_completed: 1n, next_tool: null,
        }
      }
      if (name === "complete_request") {
        result.state = intervention && context.requests === 1 && context.enqueued.length
          || todoWrite !== null && context.requests === 1 ? "completed" : "finished"
        if (result.state === "finished") emit(context, "sessions_v2", "session_finished")
      }
      if (name === "close") {
        if (slow) await new Promise(done => setTimeout(done, 25))
        emit(context, "session_runtime", "command_finished",
          { command: name, command_id: args.command_id, state: "completed" })
      }
      return success(result)
    },
  }
  const model = {
    async invoke(name, args) {
      calls.push({ capability: "session.model", name, args })
      return success([{ model_id: modelId, provider: "openai",
        reasoning_efforts: reasoningEfforts }])
    },
  }
  let nextRow = 0n
  const database = {
    async invoke(name, args) {
      calls.push({ capability: "database.events", name, args })
      if (name === "append") return success({ row_position: ++nextRow })
      if (name === "materialize_normalized_history")
        return success({ row_position: nextRow, message_count: 1 })
      if (name === "read_normalized_history")
        return success({ messages: [{ role: "system", content: "history" }] })
      if (name === "get_session_current")
        return success({ messages: [{ role: "user", content: "User says hi" }] })
      return fail(name)
    },
  }
  const registry = {
    async resolve(capability) {
      calls.push({ capability, name: "resolve" })
      if (capability === "database.events" && databaseUnavailable === "reject")
        throw { source: "sqlite_worker", operation: "resolve", type: "dependency_error",
          message: "SQLite worker has crashed", data: [{ worker: "database" }], causes: [] }
      if (capability === "database.events" && databaseUnavailable === "hang")
        return new Promise(() => {})
      return success(capability === "session.runtime" ? session
        : capability === "session.model" ? model
          : capability === "database.events" ? database : null)
    },
  }
  return { registry, calls, contexts }
}

const withTimeout = (promise) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(Error("Mock Session deadlocked")), 3000)),
])

test("canonical model history comes from DB; Session current comes from caller's UI ChatInput", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const current = { provider: "openai", model_id: "model-A", messages: [{ role: "user",
    content: [{ type: "input_text", text: "User says hi" },
      { type: "input_image", image_url: `hhasset:${"a".repeat(64)}.png` }] }] }
  const mock = registryFixture()
  await withTimeout(createSessionApi({ ...options, session_current: current, registry: mock.registry })
    .send(payload(), { push: () => 0 }))
  const databaseCalls = mock.calls.filter(call => call.capability === "database.events")
  assert.deepEqual(databaseCalls.map(call => call.name), [
    "resolve", "append", "materialize_normalized_history", "read_normalized_history",
  ])
  const configuration = mock.contexts.get("convA").config.conversation
  assert.deepEqual(configuration.history, [{ role: "system", content: "history" }])
  assert.deepEqual(configuration.current, current)
  assert.equal(mock.calls.some(call => call.name === "get_session_current"), false)
  const firstNative = mock.calls.findIndex(call => call.name === "open_persistent_runtime")
  assert.ok(firstNative > mock.calls.findIndex(call => call.name === "read_normalized_history"))
  assert.equal(mock.calls.slice(firstNative).some(call => call.capability === "database.events"), false)
})

test("a missing or invalid Chat Workspace current input is rejected before native starts", async () => {
  for (const session_current of [undefined, {}, { messages: [] },
    { model_id: "wrong", messages: [{ role: "user", content: "wrong" }] }]) {
    const options = await fixture()
    await conversation(options, "convA")
    const mock = registryFixture()
    const api = createSessionApi({ ...options, session_current, registry: mock.registry })
    await assert.rejects(withTimeout(api.send(payload(), { push: () => 0 })), failure => {
      assert.deepEqual({ source: failure.source, operation: failure.operation, type: failure.type },
        { source: "desktop_session", operation: "session_current", type: "configuration_error" })
      return true
    })
    assert.equal(mock.calls.some(call => call.name === "open_persistent_runtime"), false)
  }
})

test("TODO metadata reaches the next Request despite delayed events and survives per-Send facade recreation", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const todos = [{ content: "Verify real tool state", status: "in_progress", priority: "high" }]
  const runtime_states = new Map()
  const first = registryFixture({ todoWrite: todos })
  await withTimeout(createSessionApi({ ...options, registry: first.registry, runtime_states })
    .send(payload(), { push: () => 0 }))
  const contexts = first.calls.filter(call => call.name === "set_runtime_context")
  assert.equal(contexts.length, 2)
  assert.equal(contexts[0].args.runtime_context, "")
  assert.ok(contexts[1].args.runtime_context.includes(JSON.stringify(todos)))
  const next = registryFixture()
  await withTimeout(createSessionApi({ ...options, registry: next.registry, runtime_states })
    .send({ ...payload(), id: "input-2" }, { push: () => 0 }))
  assert.equal(next.calls.find(call => call.name === "set_runtime_context").args.runtime_context,
    contexts[1].args.runtime_context)
  assert.equal(next.calls.find(call => call.name === "register_session").args.config.conversation.context_prompt, undefined)
  assert.equal(JSON.stringify(next.calls.find(call => call.name === "register_session").args.config.conversation.history)
    .includes("runtime_state"), false)
})

test("UI Send goes through real capability and command names; all events stream unchanged", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const session = createSessionApi({ ...options, registry: mock.registry, context_prompt: "trusted" })
  const events = []
  await withTimeout(session.send(payload(), { push: (...frames) => events.push(...frames) }))
  const commands = mock.calls.filter(entry => entry.capability === "session.runtime"
    && entry.name !== "resolve").map(entry => entry.name)
  assert.deepEqual(commands.filter(name => !["stream_event", "parse_event"].includes(name)), [
    "build_session_config", "open_persistent_runtime", "register_session",
    "runtime_terminals", "set_runtime_context", "declare_request", "start_request", "request_status", "approve_tool",
    "complete_request", "close", "release_persistent_runtime",
  ])
  assert.deepEqual(events.map(frame => [frame.source, frame.type]), [
    ["session_runtime", "ready"],
    ["session_runtime", "command_finished"],
    ["sessions_v2", "request_start"],
    ["session_runtime", "command_finished"],
    ["provider", "started"],
    ["provider", "data"],
    ["provider", "data"],
    ["sessions_v2", "tool_snapshot"],
    ["sessions_v2", "tool_ready"],
    ["sessions_v2", "tool_result"],
    ["sessions_v2", "session_finished"],
    ["session_runtime", "command_finished"],
  ])
  assert.deepEqual(events.map(frame => frame.sequence), Array.from({ length: 12 }, (_, i) => BigInt(i + 1)))
  const configuration = mock.contexts.get("convA").config
  assert.equal(configuration.model.reasoning_effort, "high")
  assert.equal(configuration.runtime.network_access, "none")
  assert.equal(configuration.conversation.terminal_owner_id, "convA")
  assert.equal(configuration.conversation.conversation_id, "convA")
  assert.equal(configuration.conversation.context_prompt, "trusted")
  assert.deepEqual(configuration.conversation.history, [{ role: "system", content: "history" }])
  assert.deepEqual(configuration.conversation.current, options.session_current)
  assert.deepEqual(mock.calls.filter(call => call.name === "resolve").map(call => call.capability), [
    "session.runtime", "session.model", "database.events",
  ])
  assert.equal(mock.calls.some(call => call.name === "get_session_current"), false)
  assert.equal(mock.calls.some(call => call.name === "set_active_model"), false)
})

test("native Request inclusion proof blocks subsequent provider rows until backend commits the user in RAM", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ intervention: true })
  const delivered = []
  const proofs = []
  let enterProof
  let releaseProof
  const proofEntered = new Promise(resolve => { enterProof = resolve })
  const proofAllowed = new Promise(resolve => { releaseProof = resolve })
  let receiptPromise
  const run = createSessionApi({ ...options, registry: mock.registry,
    on_user_message_request_accepted: async proof => {
      proofs.push(proof)
      enterProof()
      await proofAllowed
      delivered.push("backend_user_committed")
    },
  }).send(payload(), {
    push(...events) {
      delivered.push(...events.map(event => `${event.source}:${event.type}`))
      return delivered.length
    },
  }, control => {
    assert.equal(control.conversationId, "convA")
    receiptPromise = control.enqueueUserMessage("intervention-2", "Please include this")
  })

  await withTimeout(proofEntered)
  const receipt = await withTimeout(receiptPromise)
  assert.deepEqual(receipt, { input_id: "intervention-2", status: "queued", queue_depth: 1 })
  assert.equal(delivered.includes("sessions_v2:user_message_request_accepted"), false)
  assert.equal(delivered.includes("backend_user_committed"), false)
  releaseProof()
  await withTimeout(run)
  assert.deepEqual(proofs, [{ conversationId: "convA", sendId: "input-1",
    inputId: "intervention-2", turnId: 2n }])
  const persisted = delivered.indexOf("backend_user_committed")
  const proof = delivered.indexOf("sessions_v2:user_message_request_accepted")
  assert.ok(persisted !== -1 && proof > persisted)
  const afterProof = delivered.slice(proof + 1)
  assert.ok(afterProof.includes("provider:started"))
  assert.ok(afterProof.includes("provider:data"))
  assert.equal(mock.calls.filter(call => call.name === "enqueue_user_message").length, 1)
  assert.equal(mock.calls.some(call => call.name === "cancel_session"), false)
})

test("native mailbox receipt failure cannot be mistaken for a user row inclusion proof", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ failing: "enqueue_user_message", intervention: true })
  const proofs = []
  let enqueue
  let controlReady
  const ready = new Promise(resolve => { controlReady = resolve })
  const run = createSessionApi({ ...options, registry: mock.registry,
    on_user_message_request_accepted: async proof => proofs.push(proof),
  }).send(payload(), { push: () => 0 }, control => {
    enqueue = control.enqueueUserMessage("unaccepted", "Should not appear")
    controlReady()
  })
  await withTimeout(ready)
  await assert.rejects(withTimeout(enqueue), cause => cause.operation === "enqueue_user_message")
  await withTimeout(run)
  assert.deepEqual(proofs, [])
  assert.equal(mock.contexts.get("convA").requests, 1)
})

test("COS-native Send binds the trusted conversation ID before registering Session V2", async () => {
  const options = await fixture()
  const mock = registryFixture({
    modelId: "chatgpt-web-cos/native-mcp",
    modelUrl: "http://127.0.0.1:20132/v1/responses",
    reasoningEfforts: [],
  })
  for (const id of ["thread-123", "thread-456"]) {
    await conversation(options, id)
    const send = payload(id)
    send.items.model_id = "chatgpt-web-cos/native-mcp"
    delete send.items.reasoning_effort
    const session = createSessionApi({ ...options, registry: mock.registry,
      session_current: { ...options.session_current, model_id: send.items.model_id } })
    await withTimeout(session.send(send, { push: () => 0 }))
    const registered = mock.contexts.get(id).config
    assert.equal(registered.model.url,
      `http://127.0.0.1:20132/v1/responses?hh_conversation_id=${id}`)
    assert.equal(registered.conversation.conversation_id, id)
  }
})

test("COS-native route rejects unrelated, pre-routed, or untrusted URLs", () => {
  const base = "http://127.0.0.1:20132/v1/responses"
  assert.equal(bindCosEndpoint(base, "other/model", "thread-123"), base)
  assert.throws(() => bindCosEndpoint(base, "chatgpt-web-cos/native-mcp", "../bad"))
  assert.throws(() => bindCosEndpoint(base + "?hh_conversation_id=other",
    "chatgpt-web-cos/native-mcp", "thread-123"))
  assert.throws(() => bindCosEndpoint("http://evil.invalid:20132/v1/responses",
    "chatgpt-web-cos/native-mcp", "thread-123"))
})

test("workspace access requires an explicit model tool and consent before granting a later worker", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const target = join(options.workspace_path, "..", "other-workspace")
  await mkdir(target)
  const mock = registryFixture({ workspaceRequest: { path: target, reason: "Edit project" } })
  const approvals = []
  const session = createSessionApi({ ...options, registry: mock.registry,
    filesystem_mode: "workspace_rw_ask",
    request_workspace_access: async request => { approvals.push(request); return true },
  })
  await withTimeout(session.send(payload(), { push: () => 0 }))
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].conversationId, "convA")
  assert.equal(approvals[0].sendId, "input-1")
  assert.equal(approvals[0].toolCallId, "workspace-tool-1")
  assert.equal(approvals[0].reason, "Edit project")
  assert.equal(approvals[0].path, target)
  const calls = mock.calls.filter(call => call.capability === "session.runtime")
    .filter(call => ["grant_sandbox_write", "approve_tool"].includes(call.name))
  assert.deepEqual(calls.map(call => call.name), ["grant_sandbox_write", "approve_tool"])
  assert.deepEqual(Object.keys(calls[0].args).sort(), ["command_id", "path", "runtime_id"])
  assert.equal(calls[0].args.path, target)
})

test("workspace deny, explicit refusal, and missing consent UI cannot grant write access", async () => {
  for (const mode of ["workspace_rw_deny", "workspace_rw_ask"]) {
    const options = await fixture()
    await conversation(options, "convA")
    const target = join(options.workspace_path, "..", "other-workspace")
    await mkdir(target)
    const mock = registryFixture({ workspaceRequest: { path: target } })
    let prompts = 0
    const session = createSessionApi({ ...options, registry: mock.registry, filesystem_mode: mode,
      request_workspace_access: mode === "workspace_rw_ask" ? async () => { prompts++; return false } : undefined,
    })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(prompts, mode === "workspace_rw_ask" ? 1 : 0)
    assert.equal(mock.calls.some(call => call.name === "grant_sandbox_write"), false)
    assert.equal(mock.calls.some(call => call.name === "approve_tool"), true)
  }
})

test("auto workspace mode grants only when RequestWorkspaceAccess is the ready tool", async () => {
  for (const workspaceRequest of [null, { path: "__USE_TARGET__" }]) {
    const options = await fixture()
    await conversation(options, "convA")
    const target = join(options.workspace_path, "..", "other-workspace")
    await mkdir(target)
    const mock = registryFixture({ workspaceRequest: workspaceRequest === null ? null : { path: target } })
    const session = createSessionApi({ ...options, registry: mock.registry,
      filesystem_mode: "workspace_rw_auto" })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(mock.calls.filter(call => call.name === "grant_sandbox_write").length,
      workspaceRequest === null ? 0 : 1)
  }
})

test("read-only workspace mode is propagated to native runtime while external writes still require consent", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const target = join(options.workspace_path, "..", "other-workspace")
  await mkdir(target)
  const mock = registryFixture({ workspaceRequest: { path: target } })
  const session = createSessionApi({ ...options, registry: mock.registry,
    filesystem_mode: "workspace_ro_ask", request_workspace_access: async () => false })
  await withTimeout(session.send(payload(), { push: () => 0 }))
  assert.equal(mock.contexts.get("convA").config.runtime.workspace_read_only, true)
  assert.equal(mock.calls.some(call => call.name === "grant_sandbox_write"), false)
})

test("missing, current or nested workspace paths are never prompted or granted", async () => {
  for (const request of [{ path: "relative" }, { path: "" }, { path: null },
    { path: "__CURRENT__" }, { path: "__NESTED__" }]) {
    const options = await fixture()
    await conversation(options, "convA")
    await mkdir(join(options.workspace_path, "nested"))
    const path = request.path === "__CURRENT__" ? options.workspace_path
      : request.path === "__NESTED__" ? join(options.workspace_path, "nested") : request.path
    const mock = registryFixture({ workspaceRequest: { path } })
    let prompts = 0
    const session = createSessionApi({ ...options, registry: mock.registry,
      filesystem_mode: "workspace_rw_ask", request_workspace_access: async () => { prompts++; return true },
    })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(prompts, 0)
    assert.equal(mock.calls.some(call => call.name === "grant_sandbox_write"), false)
  }
})

test("cancelling during a pending workspace tool consent aborts it without native grant", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const target = join(options.workspace_path, "..", "other-workspace")
  await mkdir(target)
  const mock = registryFixture({ workspaceRequest: { path: target } })
  let control
  let reached
  const waiting = new Promise(resolve => { reached = resolve })
  let aborted = false
  const session = createSessionApi({ ...options, registry: mock.registry,
    filesystem_mode: "workspace_rw_ask",
    request_workspace_access: async ({ signal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => { aborted = true; resolve(false) }, { once: true })
      reached()
    }),
  })
  const running = session.send(payload(), { push: () => 0 }, value => { control = value })
  await withTimeout(waiting)
  await withTimeout(control.cancel())
  await withTimeout(running)
  assert.equal(aborted, true)
  assert.equal(mock.calls.some(call => call.name === "grant_sandbox_write"), false)
  assert.equal(mock.calls.some(call => call.name === "approve_tool"), false)
})

test("ExtensionDeploy requires consent and a correlated native handoff before approve_tool", async () => {
  for (const allow of [false, true]) {
    const options = await fixture()
    await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: {
      name: "ExtensionDeploy", arguments: JSON.stringify({ extensionId: "sample-plugin", install: true }),
    } })
    const approvals = []
    const host = []
    const session = createSessionApi({
      ...options, registry: mock.registry,
      request_extension_deploy: async approval => {
        approvals.push(approval)
        return allow
      },
      extension_control: async (request) => {
        host.push(request)
        return { extensionId: request.extensionId, published: true, installed: true }
      },
    })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolCallId, "extension-tool-1")
    assert.equal(approvals[0].extensionId, "sample-plugin")
    assert.equal(approvals[0].install, true)
    assert.equal(host.length, allow ? 1 : 0)
    if (allow) assert.deepEqual(host[0], {
      method: "deploy", conversationId: "convA", extensionId: "sample-plugin", install: true,
    })
    const names = mock.calls.map(call => call.name)
    const externalIndex = names.indexOf("external_tool_result")
    const approveIndex = names.indexOf("approve_tool")
    assert.ok(externalIndex > -1 && approveIndex > externalIndex)
    const staged = mock.calls.find(call => call.name === "external_tool_result").args
    assert.equal(staged.tool_call_id, "extension-tool-1")
    assert.equal(staged.tool_name, "ExtensionDeploy")
    assert.equal(staged.result.error, null)
    assert.equal(staged.result.value.status, allow ? undefined : "denied")
  }
})

test("ExtensionList/Open use normal paired results without deploy consent", async () => {
  for (const [name, args] of [
    ["ExtensionList", {}], ["ExtensionOpen", { extensionId: "existing-plugin" }],
  ]) {
    const options = await fixture()
    await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: { name, arguments: JSON.stringify(args) } })
    const host = []
    let prompted = 0
    const session = createSessionApi({
      ...options, registry: mock.registry,
      request_extension_deploy: async () => { prompted++; return true },
      extension_control: async request => {
        host.push(request)
        return { extensions: [] }
      },
    })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(prompted, 0)
    assert.equal(host.length, 1)
    assert.equal(host[0].method, name === "ExtensionList" ? "list" : "open")
    assert.equal(mock.calls.find(call => call.name === "external_tool_result").args.tool_name, name)
  }
})

test("malformed ExtensionDeploy arguments return a paired error, never call Host", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ extensionCall: { name: "ExtensionDeploy", arguments: "{bad json" } })
  let calls = 0
  const session = createSessionApi({
    ...options, registry: mock.registry,
    request_extension_deploy: async () => { calls++; return true },
    extension_control: async () => { calls++; return {} },
  })
  await withTimeout(session.send(payload(), { push: () => 0 }))
  assert.equal(calls, 0)
  const external = mock.calls.find(call => call.name === "external_tool_result").args
  assert.equal(external.result.value, null)
  assert.equal(external.result.error.source, "desktop_session")
  assert.equal(external.result.error.operation, "ExtensionDeploy")
  assert.deepEqual(Object.keys(external.result.error).sort(),
    ["source", "operation", "type", "message", "data", "causes"].sort())
  assert.ok(mock.calls.some(call => call.name === "approve_tool"))
})

test("Session preserves conversation log directory independent of DB file owner", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const directory = join(options.conversation_db_directory, "workspace", "convA")
  await writeFile(join(directory, "database_owner.json"),
    JSON.stringify({ database_file: "session-recovered-2026-10-20.sqlite" }))
  const mock = registryFixture()
  const session = createSessionApi({ ...options, registry: mock.registry })
  await withTimeout(session.send(payload(), { push: () => undefined }))
  assert.equal(mock.contexts.get("convA").config.conversation.conversation_db_path, directory)
  assert.ok(mock.calls.some(item => item.capability === "database.events" && item.name === "read_normalized_history"))
})

test("Session rejects an unsafe database owner pointer before native registration", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  await writeFile(join(options.conversation_db_directory, "workspace", "convA", "database_owner.json"),
    JSON.stringify({ database_file: "../escape.db" }))
  const mock = registryFixture()
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(session.send(payload(), { push: () => undefined }),
    error => error?.type === "validation_error")
  assert.equal(mock.calls.some(item => item.name === "open_persistent_runtime"), false)
})

test("Desktop passes a shared terminal delta destination with each trusted conversation ID", async () => {
  const options = await fixture()
  await Promise.all([conversation(options, "convA"), conversation(options, "convB")])
  const mock = registryFixture()
  const route = { endpoint: "\\\\.\\pipe\\desktop-delta-hub", address: "desktop.terminal.delta" }
  const api = createSessionApi({ ...options, registry: mock.registry, terminal_delta: route })
  await Promise.all([
    api.send(payload("convA"), { push: () => 0 }),
    api.send(payload("convB"), { push: () => 0 }),
  ])
  for (const id of ["convA", "convB"]) {
    const config = mock.contexts.get(id).config.conversation
    assert.equal(config.conversation_id, id)
    assert.equal(config.terminal_owner_id, id)
    assert.equal(config.terminal_delta_address, route.address)
    assert.equal(config.terminal_delta_endpoint, route.endpoint)
  }
})

test("two conversation Send operations use independent runtimes and buffers", async () => {
  const options = await fixture()
  await Promise.all([conversation(options, "convA"), conversation(options, "convB", "internet_client")])
  const mock = registryFixture({ slow: true })
  const session = createSessionApi({ ...options, registry: mock.registry })
  const a = []
  const b = []
  await withTimeout(Promise.all([
    session.send(payload("convA"), { push: (...items) => a.push(...items) }),
    session.send(payload("convB", "internet_client", "low"), { push: (...items) => b.push(...items) }),
  ]))
  assert.equal(a.length, 12)
  assert.equal(b.length, 12)
  assert.ok(a.every(item => item.references[0].value === "convA"))
  assert.ok(b.every(item => item.references[0].value === "convB"))
  assert.notEqual(mock.contexts.get("convA").runtimeId, mock.contexts.get("convB").runtimeId)
  assert.equal(mock.contexts.get("convB").config.runtime.network_access, "internet_client")
  assert.equal(mock.contexts.get("convA").config.model.reasoning_effort, "high")
  assert.equal(mock.contexts.get("convB").config.model.reasoning_effort, "low")
})

test("fail-fast if metadata permission mismatches UI selection, before native registration", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(session.send(payload("convA", "internet_client"), { push: () => 0 }), {
    source: "desktop_session", operation: "check_access", type: "permission_denied",
  })
  assert.equal(mock.calls.some(call => call.name === "open_persistent_runtime"), false)
})

test("native plugin errors preserve their six-field cause and close bad runtimes", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ failing: "start_request" })
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(withTimeout(session.send(payload(), { push: () => 0 })), failure => {
    assert.equal(failure.source, "mock_plugin")
    assert.equal(failure.type, "state_error")
    assert.equal(failure.operation, "start_request")
    return true
  })
  assert.ok(mock.calls.some(call => call.name === "close_runtime"))
})

const crashedProcess = {
  source: "session_api", operation: "runtime_process", type: "process_error",
  message: "Session runtime exited unsuccessfully",
  data: [{ api: "ChildProcess", event: "exit", exit_code: 5, signal: null,
    pid: 127632, executable: "D:\\fixture\\homegrowth_harness.exe" }],
  causes: [],
}

test("one native crash observed by command, reader and cleanup is forwarded once", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ processError: crashedProcess })
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(withTimeout(session.send(payload(), { push: () => 0 })), failure => {
    assert.deepEqual(failure, crashedProcess)
    return true
  })
  assert.equal(mock.calls.filter(call => call.name === "close_runtime").length, 1)
  assert.equal(mock.calls.some(call => call.name === "release_persistent_runtime"), false)
})

test("a native crash and an independent cleanup error both retain their complete causes", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const cleanupError = { source: "ipc", operation: "close", type: "system_error",
    message: "CloseHandle failed", data: [{ api: "CloseHandle", code: 6 }],
    causes: [{ source: "fixture", operation: "close", type: "native_error",
      message: "Original native detail", data: [{ handle: "owned-pipe" }], causes: [] }] }
  const mock = registryFixture({ processError: crashedProcess, cleanupError })
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(withTimeout(session.send(payload(), { push: () => 0 })), failure => {
    assert.equal(failure.source, "desktop_session")
    assert.deepEqual(failure.causes, [crashedProcess, cleanupError])
    return true
  })
})

test("independent cleanup operations retain identical OS failures without a process identity", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const cleanupError = { source: "ipc", operation: "close", type: "system_error",
    message: "CloseHandle failed", data: [{ api: "CloseHandle", code: 6 }], causes: [] }
  const mock = registryFixture({ processError: crashedProcess, cleanupError, closeError: cleanupError })
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(withTimeout(session.send(payload(), { push: () => 0 })), failure => {
    assert.deepEqual(failure.causes, [crashedProcess, cleanupError, cleanupError])
    return true
  })
})

test("a failing event buffer cannot silently discard events; runtime is closed", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const session = createSessionApi({ ...options, registry: mock.registry })
  const delivered = []
  await assert.rejects(withTimeout(session.send(payload(), {
    push(...events) {
      delivered.push(...events)
      throw Error("Buffer cannot accept more events")
    },
  })), failure => {
    assert.equal(failure.source, "desktop_session")
    assert.equal(failure.type, "dependency_error")
    assert.ok(failure.causes.some(item => item.message === "Buffer cannot accept more events"))
    return true
  })
  assert.equal(delivered.length, 1)
  assert.ok(mock.calls.some(item => item.name === "close_runtime"))
  assert.equal(mock.calls.some(item => item.name === "release_persistent_runtime"), false)
})

test("factory construction does not resolve or connect plugins before Send", async () => {
  const options = await fixture()
  const mock = registryFixture()
  createSessionApi({ ...options, registry: mock.registry })
  assert.deepEqual(mock.calls, [])
})

test("a native access lease returning a different permission cannot start runtime", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  let released = false
  const session = createSessionApi({
    ...options, registry: mock.registry,
    acquire_access: async () => ({
      network_access: "internet_client",
      async close() { released = true },
    }),
  })
  await assert.rejects(session.send(payload(), { push: () => 0 }), {
    operation: "acquire_access", type: "permission_denied",
  })
  assert.equal(released, true)
  assert.equal(mock.calls.some(item => item.name === "open_persistent_runtime"), false)
})

test("bad input and same-conversation concurrent Sends cannot escape owner boundaries", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ slow: true })
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(session.send(payload("../bad"), { push: () => 0 }), {
    type: "validation_error",
  })
  const a = session.send(payload(), { push: () => 0 })
  await assert.rejects(session.send(payload(), { push: () => 0 }), {
    type: "state_error",
  })
  await withTimeout(a)
})
