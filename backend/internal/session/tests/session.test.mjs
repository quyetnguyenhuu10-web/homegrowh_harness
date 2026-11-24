import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionApi } from "../dist/session.public.js"
import { validateInput, resolveConversationDatabaseFile } from "../dist/session.validate.js"
import { normalize_error } from "../../../../package/error_contract/error.mjs"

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
  const dispatched = []
  const dispatchLifecycle = []
  return {
    normalize_error,
    dispatched,
    dispatchLifecycle,
    prepare_tool_dispatch: async request => {
      dispatchLifecycle.push({ kind: "ready", conversationId: request.conversationId,
        sendId: request.sendId })
    },
    dispatch_tool_close: (conversationId, sendId) => {
      dispatchLifecycle.push({ kind: "close", conversationId, sendId })
    },
    dispatch_tool: async request => {
      dispatched.push(request)
      const call = request.toolCall
      if (request.hostOutcome !== undefined) {
        if (request.hostOutcome.error !== null)
          return { value: null, error: request.hostOutcome.error }
        return { value: { tool_call: call, result_message: {
          role: "tool", tool_call_id: call.id,
          content: JSON.stringify(request.hostOutcome.value),
        } }, error: null }
      }
      return { value: { tool_call: call,
        result_message: { role: "tool", tool_call_id: call.id, content: "ok" } }, error: null }
    },
    workspace_path, conversation_db_directory, runtime_config_path, protocol_registry_path,
    tool_execution: { endpoint: "test-route", address: "tool.execution", policy: {
      workspace_path, runtime_path: runtime_config_path, network_access: "none",
      workspace_mode: "workspace_rw_deny", workspace_read_only: false, host_loopback: false,
      filesystem_permissions: [], tool_result_timeout_ms: 100,
    } },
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

test("flat conversation database and separately native-locked workspace metadata are independent", async () => {
  const options = await fixture()
  const id = "split-01"
  const conversation_directory = join(options.conversation_db_directory, id)
  const workspaceMetadata = join(options.workspace_path, "metadata", id)
  const repository_file = join(workspaceMetadata, "repo.json")
  await mkdir(conversation_directory, { recursive: true })
  await mkdir(workspaceMetadata, { recursive: true })
  await writeFile(repository_file, JSON.stringify({ conversation_id: id, repository: {
    path: options.workspace_path, access: "none", filesystem_access: "read_write", network_access: "none",
  } }))
  await writeFile(join(conversation_directory, "database_owner.json"), JSON.stringify({ database_file: "current.db" }))
  const paths = validateInput(payload(id), { ...options, conversation_directory, repository_file })
  assert.equal(paths.directory, conversation_directory)
  // Repository metadata and permission leases are deliberately NOT read by
  // Session. The Workspace-owned dispatcher validates them before ready.
  assert.equal(await resolveConversationDatabaseFile(paths.directory, normalize_error), "current.db")
  assert.throws(() => validateInput(payload(id), { ...options,
    conversation_directory: join(options.conversation_db_directory, "another-id"), repository_file }),
  cause => cause?.type === "configuration_error")
})

/** Per-owner native Session plugin simulator. Exactly the service Result
 * protocol, with stream_event blocking independently of command invocations.
 */
function registryFixture({ failing = null, slow = false, processError = null,
  cleanupError = null, closeError = null, workspaceRequest = null, todoWrite = null, extensionCall = null,
  modelId = "model-A", modelUrl = "https://example.test/v1/responses", injectedFailure = null,
  reasoningEfforts = ["low", "high"], intervention = false, databaseUnavailable = null,
  parallelCalls = false, parallelTerminal = false, retryFailures = false } = {}) {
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
  const fail = (name) => ({ value: null, error: injectedFailure ?? {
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
          runtime: { runtime_path: args.runtime_config_path,
            session_timeout_ms: 30 },
          protocol: { registry_path: "/fake/protocol" },
          tools: { definitions: ["read", "web", "todowrite", "TerminalRun",
            "ToolCatalog", "Execute", "RequestWorkspaceAccess"].map(name =>
              ({ type: "function", function: { name, parameters: {} } })),
            result_timeout_ms: 100 },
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
        if (retryFailures) {
          emit(context, "sessions_v2", "request_failed", { turn_id: 1n,
            error: { source: "provider", operation: "request", type: "connection_error",
              message: "Original upstream failure", data: [], causes: [] } })
          return success(result)
        }
        if (parallelCalls && context.requests > 1)
          assert.equal(context.batchApproved, true, "Next model request started before both tool results")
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
      if (name === "retry_request" && retryFailures) {
        context.requests++
        emit(context, "sessions_v2", "request_retry_started", {
          turn_id: 2n, previous_turn_id: 1n, origin_turn_id: 1n,
          attempt: args.attempt, maximum: args.maximum })
        emit(context, "sessions_v2", "request_failed", { turn_id: 2n,
          error: { source: "provider", operation: "request", type: "connection_error",
            message: "Final upstream failure", data: [], causes: [] } })
        result.result = { turn_id: 2n }
      }
      if (name === "request_status" && retryFailures) {
        const providerError = { source: "provider", operation: "request", type: "connection_error",
          message: context.requests === 1 ? "Original upstream failure" : "Final upstream failure",
          data: [], causes: [] }
        const exhausted = context.requests > 1
        if (exhausted) {
          emit(context, "sessions_v2", "request_retry_exhausted", {
            turn_id: 2n, origin_turn_id: 1n, attempt: 1, maximum: 1 })
          emit(context, "sessions_v2", "session_failed", { error: providerError })
        }
        return { value: null, error: { source: "sessions_v2", operation: "request_status",
          type: exhausted ? "request_retry_exhausted" : "request_retry_available",
          message: exhausted ? "Provider Request failed after the final retry attempt"
            : "Provider Request failed before its first response",
          data: [{ turn_id: exhausted ? 2n : 1n }], causes: [providerError] } }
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
          } } : { tool_call: { id: "default-read-1", type: "function",
            function: { name: "read", arguments: "{}" } } }),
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
      if (name === "request_status" && parallelCalls) {
        const initial = context.requests === 1
        const tools = [0, 1].map(i => ({
          tool_index: BigInt(i), ready: true, tool_call: {
            id: `parallel-${i}`, type: "function", function: {
              name: i === 0 ? "read" : "web", arguments: "{}",
            },
          },
        }))
        result.result = {
          turn_id: BigInt(context.requests), model_finished: true,
          tools_seen: initial ? 2n : 0n, tools_completed: initial
            ? BigInt(context.approvedTools ?? 0) : 0n,
          next_tool: initial ? tools[context.approvedTools ?? 0] ?? null : null,
          ready_tools: initial ? tools.slice(context.approvedTools ?? 0) : [],
        }
      }
      if (name === "request_status" && parallelTerminal) {
        const terminal = { tool_index: 0n, ready: true, tool_call: {
          id: "terminal-batch-0", type: "function", function: {
            name: "TerminalRun", arguments: JSON.stringify({
              commands: ["echo batch"], sandbox: false,
            }),
          },
        } }
        result.result = {
          turn_id: 1n, model_finished: true, tools_seen: 1n, tools_completed: 0n,
          next_tool: terminal,
          ready_tools: [terminal, { tool_index: 1n, ready: true, tool_call: {
            id: "read-after-terminal", type: "function",
            function: { name: "read", arguments: JSON.stringify({ paths: ["README.md"] }) },
          } }],
        }
      }
      if (name === "approve_tools") {
        assert.equal(parallelCalls, true)
        assert.deepEqual(args.tool_indices.map(String), ["0", "1"])
        assert.equal(context.requests, 1)
        for (const index of args.tool_indices)
          emit(context, "sessions_v2", "tool_result", {
            call_id: `parallel-${index}`, result: {
              role: "tool", tool_call_id: `parallel-${index}`, content: "ok",
            },
          })
        context.batchApproved = true
        result.result = {
          turn_id: 1n, model_finished: true, tools_seen: 2n, tools_completed: 2n,
          next_tool: null, ready_tools: [],
        }
      }
      if (name === "approve_tool") {
        if (processError) {
          context.crashed = true
          context.finished = true
          context.frames = []
          context.waiting?.()
          return { value: null, error: structuredClone(processError) }
        }
        if (parallelCalls) {
          const index = Number(args.tool_index)
          assert.equal(index, context.approvedTools ?? 0)
          emit(context, "sessions_v2", "tool_result", {
            call_id: `parallel-${index}`,
            result: { role: "tool", tool_call_id: `parallel-${index}`, content: "ok" },
          })
          context.approvedTools = index + 1
          context.batchApproved = context.approvedTools === 2
        } else if (todoWrite === null) emit(context, "sessions_v2", "tool_result", { tool_index: 0 })
        else emit(context, "sessions_v2", "tool_result", {
          call_id: "todo-write-1", result: { role: "tool", tool_call_id: "todo-write-1",
            content: JSON.stringify({ results: [{ ok: true, error: null,
              value: { metadata: { todos: todoWrite } } }] }) },
        })
        result.result = parallelCalls ? {
          turn_id: 1n, model_finished: true, tools_seen: 2n,
          tools_completed: BigInt(context.approvedTools ?? 0),
          next_tool: context.approvedTools === 1 ? { tool_index: 1n, ready: true,
            tool_call: { id: "parallel-1", type: "function",
              function: { name: "web", arguments: "{}" } } } : null,
        } : {
          turn_id: 1n, model_finished: true, tools_seen: 1n,
          tools_completed: 1n, next_tool: null,
        }
      }
      if (name === "complete_request") {
        result.state = parallelCalls && context.requests === 1
          || intervention && context.requests === 1 && context.enqueued.length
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
      if (name === "read_normalized_history_all")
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

test("two different provider tools require two externally returned results before next model request", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ parallelCalls: true })
  const events = []
  await withTimeout(createSessionApi({ ...options, registry: mock.registry })
    .send(payload(), { push: (...frames) => events.push(...frames) }))
  const runtimeCalls = mock.calls.filter(call => call.capability === "session.runtime")
  assert.equal(runtimeCalls.filter(call => call.name === "approve_tools").length, 0)
  assert.equal(runtimeCalls.filter(call => call.name === "approve_tool").length, 2)
  assert.deepEqual(options.dispatched.map(item => item.toolCall.id), ["parallel-0", "parallel-1"])
  assert.equal(runtimeCalls.filter(call => call.name === "start_request").length, 2)
  assert.deepEqual(events.filter(event => event.source === "sessions_v2" && event.type === "tool_result")
    .map(event => event.data.call_id), ["parallel-0", "parallel-1"])
})

const withTimeout = (promise) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(Error("Mock Session deadlocked")), 3000)),
])

test("last failed native retry preserves first provider error and closes with terminal failure", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ retryFailures: true })
  const events = []
  const waiting = []
  const session = createSessionApi({ ...options, registry: mock.registry,
    max_request_retries: 1,
    on_retry_waiting: info => waiting.push({
      ...info, retriesStarted: mock.calls.filter(call => call.name === "retry_request").length,
    }) })
  let timeout
  try {
    await assert.rejects(Promise.race([
      session.send(payload(), { push: (...frames) => events.push(...frames) }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(Error("Retry timeout")), 9000) }),
    ]), failure => {
      assert.equal(failure.type, "dependency_error")
      assert.equal(failure.operation, "retry_request")
      assert.match(failure.message, /Original upstream failure.*1 lần thử lại/)
      assert.equal(failure.causes[0].message, "Original upstream failure")
      assert.equal(failure.causes.at(-1).type, "request_retry_exhausted")
      assert.equal(failure.causes.at(-1).causes[0].message, "Final upstream failure")
      return true
    })
  } finally { clearTimeout(timeout) }
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0].retriesStarted, 0, "Backoff notice must precede native retry start")
  assert.deepEqual(mock.calls.filter(call => call.name === "retry_request")
    .map(call => [call.args.attempt, call.args.maximum]), [[1, 1]])
  assert.ok(events.some(event => event.type === "request_retry_exhausted"))
  assert.ok(events.some(event => event.type === "session_failed"))
  assert.equal(mock.calls.filter(call => call.name === "close_runtime").length, 1)
})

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
    "resolve", "read_normalized_history_all",
  ])
  const configuration = mock.contexts.get("convA").config.conversation
  assert.deepEqual(configuration.history, [{ role: "system", content: "history" }])
  assert.deepEqual(configuration.current, current)
  assert.equal(mock.calls.some(call => call.name === "get_session_current"), false)
  const firstNative = mock.calls.findIndex(call => call.name === "open_persistent_runtime")
  assert.ok(firstNative > mock.calls.findIndex(call => call.name === "read_normalized_history_all"))
  assert.equal(mock.calls.slice(firstNative).some(call => call.capability === "database.events"), false)
})

test("Codex identity arrives at native Session through the public endpoint", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({
    modelId: "codex/gpt-6.1-sol",
    modelUrl: "http://127.0.0.1:20128/v1/responses",
  })
  const input = { ...payload(), items: {
    model_id: "codex/gpt-6.1-sol", access: "none", reasoning_effort: "high",
  } }
  await withTimeout(createSessionApi({ ...options, registry: mock.registry,
    session_current: { model_id: input.items.model_id,
      messages: [{ role: "user", content: input.text }] },
  }).send(input, { push: () => 0 }))
  assert.equal(mock.contexts.get("convA").config.model.url,
    "http://127.0.0.1:20128/v1/responses?hh_conversation_id=convA")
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

test("TODO tool results remain ordinary events without runtime snapshot commands", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const todos = [{ content: "Verify real tool state", status: "in_progress", priority: "high" }]
  const first = registryFixture({ todoWrite: todos })
  const received = []
  await withTimeout(createSessionApi({ ...options, registry: first.registry })
    .send(payload(), { push: (...events) => received.push(...events) }))
  assert.ok(received.some(event => event.source === "sessions_v2" && event.type === "tool_result"))
  assert.ok(first.calls.every(call => call.name !== "runtime_terminals" && call.name !== "set_runtime_context"))
  const next = registryFixture()
  await withTimeout(createSessionApi({ ...options, registry: next.registry })
    .send({ ...payload(), id: "input-2" }, { push: () => 0 }))
  assert.ok(next.calls.every(call => call.name !== "runtime_terminals" && call.name !== "set_runtime_context"))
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
    "declare_request", "start_request", "request_status",
    "external_tool_result", "approve_tool",
    "complete_request", "close", "release_persistent_runtime",
  ])
  assert.deepEqual(events.map(frame => [frame.source, frame.type]), [
    ["host_desktop", "user_message"],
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
  assert.deepEqual(events.slice(1).map(frame => frame.sequence),
    Array.from({ length: 12 }, (_, i) => BigInt(i + 1)))
  const configuration = mock.contexts.get("convA").config
  assert.equal(configuration.model.reasoning_effort, "high")
  assert.equal(Object.hasOwn(configuration.runtime, "network_access"), false)
  assert.equal(Object.hasOwn(configuration.conversation, "terminal_owner_id"), false)
  assert.equal(Object.hasOwn(configuration.conversation, "conversation_id"), false)
  assert.deepEqual(options.dispatchLifecycle.map(item => item.kind), ["ready", "close"])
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

test("workspace access requires an explicit model tool and consent before Workspace updates its dispatcher", async () => {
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
  assert.deepEqual(options.dispatched.map(call => call.approvedWritePaths), [[target]])
  assert.equal(mock.calls.some(call => call.name === "grant_sandbox_write"), false)
  assert.equal(mock.calls.some(call => call.name === "approve_tool"), true)
})

test("Workspace dispatcher failure preserves its cause and never approves a tool", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const target = join(options.workspace_path, "..", "other-workspace")
  await mkdir(target)
  const injectedFailure = { source: "account_sandbox", operation: "grant_sandbox_write", type: "system_error",
    message: "Native grant failed", data: [{ api: "grant", code: 5, path: target }],
    causes: [{ source: "os", operation: "open", type: "system_error", message: "Access denied",
      data: [{ code: 5 }], causes: [] }] }
  const mock = registryFixture({ workspaceRequest: { path: target } })
  let closed = false
  const session = createSessionApi({ ...options, registry: mock.registry, filesystem_mode: "workspace_rw_ask",
    dispatch_tool: async request => {
      assert.deepEqual(request.approvedWritePaths, [target])
      throw injectedFailure
    },
    dispatch_tool_close: () => { closed = true },
    request_workspace_access: async () => true,
  })
  await assert.rejects(withTimeout(session.send(payload(), { push: () => 0 })), cause => {
    assert.deepEqual(cause, injectedFailure)
    return true
  })
  assert.equal(mock.calls.some(call => call.name === "approve_tool"), false)
  assert.equal(mock.calls.some(call => call.name === "close_runtime"), true)
  assert.equal(closed, true)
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

test("a ready RequestWorkspaceAccess forwards a write path to Workspace only after explicit consent", async () => {
  for (const { hasRequest, consent } of [
    { hasRequest: false, consent: true },
    { hasRequest: true, consent: undefined },
    { hasRequest: true, consent: false },
    { hasRequest: true, consent: true },
  ]) {
    const options = await fixture()
    await conversation(options, "convA")
    const target = join(options.workspace_path, "..", "other-workspace")
    await mkdir(target)
    const mock = registryFixture({ workspaceRequest: hasRequest ? { path: target } : null })
    const approvals = []
    const session = createSessionApi({ ...options, registry: mock.registry,
      request_workspace_access: consent === undefined ? undefined : async request => {
        approvals.push(request)
        return consent
      } })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(mock.calls.filter(call => call.name === "grant_sandbox_write").length, 0)
    assert.equal(approvals.length, hasRequest && consent !== undefined ? 1 : 0)
    if (approvals.length) {
      assert.equal(approvals[0].toolCallId, "workspace-tool-1")
      assert.equal(approvals[0].path, target)
    }
    assert.deepEqual(options.dispatched.map(call => call.approvedWritePaths),
      [hasRequest && consent === true ? [target] : []])
  }
})

test("read-only workspace policy belongs to Tool Dispatcher, not native Session", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const target = join(options.workspace_path, "..", "other-workspace")
  await mkdir(target)
  const mock = registryFixture({ workspaceRequest: { path: target } })
  const session = createSessionApi({ ...options, registry: mock.registry,
    filesystem_mode: "workspace_ro_ask", request_workspace_access: async () => false })
  await withTimeout(session.send(payload(), { push: () => 0 }))
  assert.equal(Object.hasOwn(mock.contexts.get("convA").config.runtime, "workspace_read_only"), false)
  assert.deepEqual(options.dispatched.map(item => item.approvedWritePaths), [[]])
  assert.equal(mock.calls.some(call => call.name === "grant_sandbox_write"), false)
})

test("invalid paths fail, but current and nested workspace directories can request grants", async () => {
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
    const valid = request.path === "__CURRENT__" || request.path === "__NESTED__"
    assert.equal(prompts, valid ? 1 : 0)
    assert.equal(mock.calls.some(call => call.name === "grant_sandbox_write"), false)
    assert.deepEqual(options.dispatched.map(call => call.approvedWritePaths),
      [valid ? [path] : []])
  }
})

test("read-only directories and descendants require consent for Workspace dispatcher updates", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const docs = join(options.workspace_path, "docs")
  const nested = join(docs, "child")
  await mkdir(nested, { recursive: true })
  for (const candidate of [docs, nested]) {
    const mock = registryFixture({ workspaceRequest: { path: candidate } })
    const approvals = []
    const session = createSessionApi({ ...options, registry: mock.registry,
      filesystem_mode: "workspace_rw_ask", read_only_folders: [docs],
      request_workspace_access: async request => { approvals.push(request); return true },
    })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(approvals.length, 1)
    assert.deepEqual(options.dispatched.map(call => call.approvedWritePaths).at(-1), [candidate])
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
    assert.equal(JSON.parse(staged.result.value.result_message.content).status,
      allow ? undefined : "denied")
  }
})

test("TerminalRun sandbox:false requires consent for the exact Chat Workspace dispatcher call", async () => {
  for (const allow of [true, false]) {
    const options = await fixture()
    await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: {
      name: "TerminalRun",
      arguments: JSON.stringify({ commands: ["echo first", "echo second"], pty: false, sandbox: false }),
    } })
    const approvals = []
    const session = createSessionApi({ ...options, registry: mock.registry,
      request_terminal_unsandboxed: async approval => { approvals.push(approval); return allow },
    })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolCallId, "extension-tool-1")
    assert.equal(approvals[0].turnId, 1n)
    assert.equal(approvals[0].toolIndex, 0n)
    assert.deepEqual(approvals[0].commands, ["echo first", "echo second"])
    assert.equal(approvals[0].childIndex, undefined)
    assert.equal(mock.calls.some(call => call.name === "grant_terminal_unsandboxed"), false)
    assert.deepEqual(options.dispatched.map(call => [call.trustedUnsandboxed,
      call.hostOutcome?.error?.operation ?? null]), allow
      ? [[true, null]] : [[false, "terminal_unsandboxed"]])
    const approve = mock.calls.findIndex(call => call.name === "approve_tool")
    assert.ok(approve >= 0)
    assert.equal(mock.calls.some(call => call.name === "approve_tools"), false)
  }
})

test("Cancel while TerminalRun consent is pending aborts without a native grant or process", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ extensionCall: {
    name: "TerminalRun", arguments: JSON.stringify({ commands: ["echo pending"], sandbox: false }),
  } })
  let control
  let reached
  const waiting = new Promise(resolve => { reached = resolve })
  let aborted = false
  const session = createSessionApi({ ...options, registry: mock.registry,
    request_terminal_unsandboxed: async ({ signal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => { aborted = true; resolve(false) }, { once: true })
      reached()
    }),
  })
  const running = session.send(payload(), { push: () => 0 }, value => { control = value })
  await withTimeout(waiting)
  await withTimeout(control.cancel())
  await withTimeout(running)
  assert.equal(aborted, true)
  assert.equal(mock.calls.some(call => call.name === "grant_terminal_unsandboxed"), false)
  assert.equal(mock.calls.some(call => call.name === "approve_tool"), false)
})

test("TerminalRun with default sandbox does not ask or grant; absent callback fails closed", async () => {
  for (const sandbox of [undefined, true, false]) {
    const options = await fixture()
    await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: { name: "TerminalRun",
      arguments: JSON.stringify({ commands: ["echo safe"], ...(sandbox === undefined ? {} : { sandbox }) }),
    } })
    const session = createSessionApi({ ...options, registry: mock.registry })
    await withTimeout(session.send(payload(), { push: () => 0 }))
    assert.equal(mock.calls.some(call => call.name === "grant_terminal_unsandboxed"), false)
    assert.equal(mock.calls.some(call => call.name === "approve_tool"), true)
  }
})

test("Execute partial refusal forwards only confirmed child permission to Chat Workspace", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const execute = { calls: [
    { id: "safe", tool: "TerminalRun", data: { commands: ["echo sandboxed"] } },
    { id: "allow", tool: "TerminalRun", data: { commands: ["echo allowed"], sandbox: false } },
    { id: "deny", tool: "TerminalRun", data: { commands: ["echo denied"], sandbox: false } },
  ] }
  const mock = registryFixture({ extensionCall: {
    name: "Execute", arguments: JSON.stringify(execute),
  } })
  const approvals = []
  await withTimeout(createSessionApi({ ...options, registry: mock.registry,
    request_terminal_unsandboxed: async approval => {
      approvals.push(approval)
      return approval.childId === "allow"
    },
  }).send(payload(), { push: () => 0 }))
  assert.deepEqual(approvals.map(item => [item.childId, item.childIndex, item.commands]),
    [["allow", 1, ["echo allowed"]], ["deny", 2, ["echo denied"]]])
  assert.equal(mock.calls.some(call => call.name === "grant_terminal_unsandboxed"), false)
  assert.deepEqual(options.dispatched.map(call => call.approvedChildren), [[1]])
  assert.ok(mock.calls.findIndex(call => call.name === "approve_tool")
    > mock.calls.findIndex(call => call.name === "external_tool_result"))
})

test("Execute fully-approved sandbox:false children forward only exact indices to Chat Workspace", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ extensionCall: {
    name: "Execute", arguments: JSON.stringify({ calls: [
      { id: "safe", tool: "read", data: { paths: ["README.md"] } },
      { id: "first", tool: "TerminalRun", data: { commands: ["echo one"], sandbox: false } },
      { id: "second", tool: "TerminalRun", data: { commands: ["echo two"], sandbox: false } },
    ] }),
  } })
  await withTimeout(createSessionApi({ ...options, registry: mock.registry,
    request_terminal_unsandboxed: async () => true,
  }).send(payload(), { push: () => 0 }))
  assert.equal(mock.calls.some(call => call.name === "grant_terminal_unsandboxed"), false)
  assert.deepEqual(options.dispatched.map(call => call.approvedChildren), [[1, 2]])
  assert.ok(mock.calls.findIndex(call => call.name === "approve_tool")
    > mock.calls.findIndex(call => call.name === "external_tool_result"))
})

test("ready-tools batch never bypasses unsandboxed TerminalRun consent", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ parallelTerminal: true })
  const approvals = []
  await withTimeout(createSessionApi({ ...options, registry: mock.registry,
    request_terminal_unsandboxed: async approval => { approvals.push(approval); return false },
  }).send(payload(), { push: () => 0 }))
  assert.equal(approvals.length, 1)
  assert.equal(mock.calls.some(call => call.name === "approve_tools"), false)
  assert.equal(mock.calls.some(call => call.name === "grant_terminal_unsandboxed"), false)
})

test("failed Chat Workspace dispatcher handshake prevents model and tool launch", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ extensionCall: {
    name: "TerminalRun", arguments: JSON.stringify({ commands: ["echo deny"], sandbox: false }),
  } })
  const preflightError = { source: "chat_workspace", operation: "tool_dispatch_start",
    type: "permission_denied", message: "Dispatcher sandbox unavailable", data: [], causes: [] }
  await assert.rejects(withTimeout(createSessionApi({ ...options, registry: mock.registry,
    prepare_tool_dispatch: async () => { throw preflightError },
    request_terminal_unsandboxed: async () => true,
  }).send(payload(), { push: () => 0 })), issue =>
    issue.source === preflightError.source && issue.operation === preflightError.operation)
  assert.equal(mock.calls.some(call => call.name === "approve_tool"), false)
  assert.equal(mock.calls.some(call => call.name === "open_persistent_runtime"), false)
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
    assert.equal(options.dispatched.length, 1)
    assert.equal(options.dispatched[0].toolCall.id, "extension-tool-1")
    assert.equal(options.dispatched[0].toolCall.function.name, name)
    assert.equal(String(options.dispatched[0].turnId), "1")
    assert.deepEqual(options.dispatched[0].hostOutcome, { value: { extensions: [] }, error: null })
  }
})

test("Execute with Extension children stages one correlated parent result before approval", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const execute = { calls: [
    { id: "list", tool: "ExtensionList", data: {} },
    { id: "open", tool: "ExtensionOpen", data: { extensionId: "existing-plugin" } },
  ] }
  const mock = registryFixture({ extensionCall: {
    name: "Execute", arguments: JSON.stringify(execute),
  } })
  const operations = []
  const session = createSessionApi({ ...options, registry: mock.registry,
    extension_control: async request => {
      operations.push(request.method)
      return request.method === "list" ? { extensions: [] } : { opened: true }
    },
  })
  await withTimeout(session.send(payload(), { push: () => 0 }))
  assert.deepEqual(operations, ["list", "open"])
  const stage = mock.calls.find(call => call.name === "external_tool_result")
  const approve = mock.calls.find(call => call.name === "approve_tool")
  assert.ok(stage && approve)
  assert.ok(mock.calls.indexOf(stage) < mock.calls.indexOf(approve))
  assert.equal(stage.args.tool_call_id, "extension-tool-1")
  assert.equal(stage.args.tool_name, "Execute")
  assert.equal(stage.args.result.error, null)
  assert.equal(options.dispatched.length, 1)
  assert.equal(options.dispatched[0].toolCall.function.name, "Execute")
  assert.deepEqual(options.dispatched[0].hostOutcome, { value: { results: [
    { id: "list", value: { extensions: [] }, error: null },
    { id: "open", value: { opened: true }, error: null },
  ] }, error: null })
  assert.deepEqual(JSON.parse(stage.args.result.value.result_message.content), { results: [
    { id: "list", value: { extensions: [] }, error: null },
    { id: "open", value: { opened: true }, error: null },
  ] })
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
  assert.ok(mock.calls.some(item => item.capability === "database.events" && item.name === "read_normalized_history_all"))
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

test("native Session never receives Workspace terminal delta routes or ownership policy", async () => {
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
    for (const key of ["conversation_id", "terminal_owner_id", "terminal_delta_address",
      "terminal_delta_endpoint"]) assert.equal(Object.hasOwn(config, key), false)
    assert.deepEqual(options.dispatchLifecycle.filter(event => event.conversationId === id)
      .map(event => event.kind), ["ready", "close"])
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
  assert.equal(a.length, 13)
  assert.equal(b.length, 13)
  assert.ok(a.every(item => item.references[0].value === "convA"))
  assert.ok(b.every(item => item.references[0].value === "convB"))
  assert.notEqual(mock.contexts.get("convA").runtimeId, mock.contexts.get("convB").runtimeId)
  assert.equal(Object.hasOwn(mock.contexts.get("convB").config.runtime, "network_access"), false)
  assert.deepEqual(options.dispatchLifecycle.filter(event => event.kind === "ready")
    .map(event => event.conversationId).sort(), ["convA", "convB"])
  assert.equal(mock.contexts.get("convA").config.model.reasoning_effort, "high")
  assert.equal(mock.contexts.get("convB").config.model.reasoning_effort, "low")
})

test("Chat Workspace repository permission rejection prevents native Session registration", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const denied = { source: "chat_workspace", operation: "tool_policy", type: "permission_denied",
    message: "Repository permission differs from Send", data: [], causes: [] }
  const session = createSessionApi({ ...options, registry: mock.registry,
    prepare_tool_dispatch: async () => { throw denied } })
  await assert.rejects(session.send(payload("convA", "internet_client"), { push: () => 0 }), {
    source: "chat_workspace", operation: "tool_policy", type: "permission_denied",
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

test("a failing event buffer cannot silently discard the pre-native user event or open a runtime", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const session = createSessionApi({ ...options, registry: mock.registry })
  const delivered = []
  await assert.rejects(withTimeout(session.send(payload(), {
    push(...events) {
      delivered.push(...events)
      if (events.some(event => event.source === "host_desktop"
        && event.type === "user_message"))
        throw Error("Buffer cannot accept more events")
    },
  })), failure => {
    assert.equal(failure.source, "desktop_session")
    assert.match(JSON.stringify(failure), /Buffer cannot accept more events/)
    return true
  })
  assert.equal(delivered.filter(event => event.source === "host_desktop"
    && event.type === "user_message").length, 1)
  assert.equal(mock.calls.some(item => item.name === "open_persistent_runtime"), false)
  assert.equal(mock.calls.some(item => item.name === "start_request"), false)
  assert.equal(mock.calls.some(item => item.name === "close_runtime"), false)
})

test("factory construction does not resolve or connect plugins before Send", async () => {
  const options = await fixture()
  const mock = registryFixture()
  createSessionApi({ ...options, registry: mock.registry })
  assert.deepEqual(mock.calls, [])
})

test("a refused Chat Workspace native policy lease cannot start the model Session", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const denied = { source: "chat_workspace", operation: "tool_policy", type: "permission_denied",
    message: "Native repo.json lease rejected selected permission", data: [], causes: [] }
  const session = createSessionApi({
    ...options, registry: mock.registry,
    prepare_tool_dispatch: async () => { throw denied },
  })
  await assert.rejects(session.send(payload(), { push: () => 0 }), {
    operation: "tool_policy", type: "permission_denied",
  })
  assert.deepEqual(options.dispatchLifecycle, [])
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


test("final config persistence precedes native open and settles once across tool continuation", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture({ parallelCalls: true })
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const ready = new Promise(resolve => { entered = resolve })
  const snapshots = []
  const session = createSessionApi({ ...options, registry: mock.registry, context_prompt: "trusted",
    read_only_folders: ["D:/readonly"],
    on_session_config: async config => {
      snapshots.push(structuredClone(config))
      config.model.id = "observer-mutation"
      entered()
      await gate
    } })
  const run = session.send(payload(), { push: () => 0 })
  let settled = false
  void run.finally(() => { settled = true }).catch(() => {})
  try {
    await withTimeout(ready)
    assert.equal(mock.calls.some(call => call.name === "open_persistent_runtime"), false)
    assert.equal(mock.calls.some(call => call.name === "start_request"), false)
    assert.equal(settled, false)
  } finally { release() }
  await withTimeout(run)
  assert.equal(snapshots.length, 1)
  const actual = mock.contexts.get("convA").config
  assert.deepEqual(snapshots[0], actual)
  assert.equal(actual.model.id, "model-A")
  assert.equal(actual.model.reasoning_effort, "high")
  assert.equal(Object.hasOwn(actual.runtime, "network_access"), false)
  assert.equal(Object.hasOwn(actual, "tools"), false)
  assert.ok(Array.isArray(actual.model.provider_tools))
  assert.deepEqual(options.dispatchLifecycle.map(event => event.kind), ["ready", "close"])
  assert.equal(actual.conversation.context_prompt, "trusted")
  assert.equal(mock.calls.filter(call => call.name === "start_request").length, 2)
})

test("config persistence failure closes resident before native Session opens", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const original = { source: "database", operation: "append_delivery", type: "system_error",
    message: "SQLite write failed", data: [{ code: 5 }], causes: [] }
  let closed = 0
  const session = createSessionApi({ ...options, registry: mock.registry,
    dispatch_tool_close: () => { closed++ },
    on_session_config: async () => { throw original } })
  await assert.rejects(withTimeout(session.send(payload(), { push: () => 0 })), failure => {
    assert.deepEqual(failure, original)
    return true
  })
  assert.equal(closed, 1)
  assert.equal(mock.calls.some(call => call.name === "open_persistent_runtime"), false)
  assert.equal(mock.calls.some(call => call.name === "start_request"), false)
})

test("Cancel during preflight plugin resolution never starts native or writes the config receipt", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const abort = new AbortController()
  let entered, release, configWrites = 0
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const registry = { async resolve(capability) {
    if (capability === "session.model") { entered(); await gate }
    return mock.registry.resolve(capability)
  } }
  const session = createSessionApi({ ...options, registry,
    preflight_cancel_signal: abort.signal,
    on_session_config: async () => { configWrites++ } })
  const run = session.send(payload(), { push: () => 0 })
  await withTimeout(ready)
  abort.abort()
  try { await assert.rejects(withTimeout(run), { type: "cancelled_before_native" }) }
  finally { release() }
  assert.equal(mock.calls.some(call => call.name === "open_persistent_runtime"), false)
  assert.equal(configWrites, 0)
})


test("prepared Workspace execution route stays private while native Session approves the provider tool", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  let recorded
  const endpoint = "\\\\.\\pipe\\hh-session-tool-test"
  const session = createSessionApi({ ...options, registry: mock.registry,
    tool_execution: { endpoint, address: "tool.execution", policy: {
        workspace_path: options.workspace_path, runtime_path: options.runtime_config_path,
        network_access: "none", workspace_mode: "workspace_rw_deny", workspace_read_only: false,
        host_loopback: false, filesystem_permissions: [], tool_result_timeout_ms: 100,
      } },
    async on_session_config(config) { recorded = config },
  })
  await withTimeout(session.send(payload(), { push: () => 0 }))
  const registration = mock.calls.find(entry => entry.name === "register_session")
  assert.deepEqual(registration.args.config.runtime.tool_executor, { endpoint, address: "tool.execution" })
  assert.equal(Object.hasOwn(registration.args.config.runtime, "workspace_path"), false,
    "Root native Session must not receive Chat's repository path")
  assert.equal(Object.hasOwn(recorded.runtime, "workspace_path"), false,
    "Persisted native config must not include Chat's repository path")
  assert.equal(Object.hasOwn(recorded.runtime, "tool_executor"), false)
  assert.equal(mock.calls.some(entry => entry.name === "external_tool_result"), false)
  assert.equal(mock.calls.some(entry => entry.name === "approve_tool"), true)
  assert.equal(options.dispatched.length, 0)
})

test("Session rejects a missing Chat-prepared executor and unsafe policy before native registration", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  for (const tool_execution of [
    undefined,
    { ...options.tool_execution, address: "" },
    { ...options.tool_execution, policy: {
      ...options.tool_execution.policy, network_access: "unrestricted",
    } },
    { ...options.tool_execution, policy: {
      ...options.tool_execution.policy, workspace_path: join(options.workspace_path, "other"),
    } },
  ]) {
    const mock = registryFixture()
    const api = createSessionApi({ ...options, registry: mock.registry, tool_execution })
    await assert.rejects(withTimeout(api.send(payload(), { push: () => 0 })),
      cause => cause?.source === "desktop_session" && cause.type === "protocol_error")
    assert.equal(mock.calls.some(call => call.name === "register_session"), false)
  }
})

test("Chat-prepared Root approves conversation tools without staging Host results", async () => {
  for (const call of [
    { name: "SendMessage", arguments: JSON.stringify({ conversationId: "B", text: "Hello" }) },
    { name: "ListConversations", arguments: "{}" },
    { name: "Execute", arguments: JSON.stringify({ statusMessage: "Conversation tools", calls: [
      { id: "message", tool: "SendMessage", data: { conversationId: "B", text: "Hello" } },
      { id: "list", tool: "ListConversations", data: {} },
    ] }) },
  ]) {
    const options = await fixture(); await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: call })
    const prepared = { model: { id: "model-A", reasoning_effort: "high" } }
    await withTimeout(createSessionApi({ ...options, registry: mock.registry,
      prepared_static_config: prepared, prepared_model_provider: "openai",
      send_message: async () => { assert.fail("Root must not deliver Chat messages") },
      list_conversations: async () => { assert.fail("Root must not list Chat conversations") },
    }).send(payload(), { push: () => 0 }))
    assert.equal(mock.calls.some(entry => entry.name === "external_tool_result"), false)
    assert.equal(mock.calls.some(entry => entry.name === "approve_tool"), true)
    assert.equal(mock.calls.some(entry => entry.name === "list_models"), false)
  }
})

test("standard conversation tools stage exact native results and keep caller identity out of model arguments", async () => {
  for (const nested of [false, true]) {
    const options = await fixture(); await conversation(options, "convA")
    const data = { conversationId: "target-B", text: "Hello from A" }
    const calls = []
    const call = nested ? { name: "Execute", arguments: JSON.stringify({ calls: [
      { id: "message", tool: "SendMessage", data }, { id: "list", tool: "ListConversations", data: {} },
    ] }) } : { name: "SendMessage", arguments: JSON.stringify(data) }
    const mock = registryFixture({ extensionCall: call })
    const api = createSessionApi({ ...options, registry: mock.registry,
      send_message: async request => { calls.push(request); return { accepted: true, conversationId: request.conversationId, inputId: request.id, delivery: "intervention" } },
      list_conversations: async () => ({ currentConversationId: "convA", conversations: [
        { id: "convA", title: "Caller", status: "active" }, { id: "target-B", title: "B", status: "idle" },
      ] }),
    })
    await withTimeout(api.send(payload(), { push: () => 0 }))
    assert.equal(calls.length, 1)
    assert.match(calls[0].id, /^tool-send:[a-f0-9]{64}$/)
    assert.deepEqual({ ...calls[0], id: undefined }, { ...data, id: undefined })
    const staged = mock.calls.find(entry => entry.name === "external_tool_result")
    const approved = mock.calls.find(entry => entry.name === "approve_tool")
    assert.ok(mock.calls.indexOf(staged) < mock.calls.indexOf(approved))
    assert.equal(staged.args.tool_call_id, "extension-tool-1")
    assert.equal(staged.args.tool_name, nested ? "Execute" : "SendMessage")
    assert.equal(staged.args.result.error, null)
    if (nested) {
      // Opcode 17 stages the value itself; Native owns result_message creation.
      const decoded = staged.args.result.value
      assert.equal(decoded.results[0].id, "message")
      const listed = decoded.results[1].value
      assert.equal(listed.currentConversationId, "convA")
      assert.deepEqual(listed.conversations, [
        { id: "convA", title: "Caller", status: "active" }, { id: "target-B", title: "B", status: "idle" },
      ])
    }
  }
})

test("ListConversations accepts no model-selected repository or sender", async () => {
  for (const args of [{}, { repositoryPath: "D:/other" }, { senderId: "other" }]) {
    const options = await fixture(); await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: { name: "ListConversations", arguments: JSON.stringify(args) } })
    let count = 0
    const api = createSessionApi({ ...options, registry: mock.registry,
      list_conversations: async () => { count++; return { conversations: [] } },
    })
    await withTimeout(api.send(payload(), { push: () => 0 }))
    const staged = mock.calls.find(entry => entry.name === "external_tool_result").args.result
    assert.equal(count, Object.keys(args).length ? 0 : 1)
    if (Object.keys(args).length) assert.equal(staged.error.type, "validation_error")
    else assert.deepEqual(staged.value, { conversations: [] })
  }
})

test("SendMessage validates text/extra fields before callback and preserves original delivery errors", async () => {
  const original = { source: "sessions_v2", operation: "enqueue_user_message", type: "state_error", message: "Session ended",
    data: [{ input_id: "trusted" }], causes: [{ source: "native", operation: "enqueue", type: "os_error", message: "root", data: [], causes: [] }] }
  for (const data of [
    { conversationId: "B", text: " " }, { conversationId: "B", text: "x\0y" },
    { conversationId: "B", text: "é".repeat(32769) }, { conversationId: "B", text: "hello", senderId: "forged" },
    { conversationId: "B", text: "valid" },
  ]) {
    const options = await fixture(); await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: { name: "SendMessage", arguments: JSON.stringify(data) } })
    let count = 0
    const api = createSessionApi({ ...options, registry: mock.registry, send_message: async () => { count++; throw original } })
    await withTimeout(api.send(payload(), { push: () => 0 }))
    const staged = mock.calls.find(entry => entry.name === "external_tool_result").args.result
    assert.equal(count, data.text === "valid" ? 1 : 0)
    assert.equal(staged.value, null)
    if (count) assert.deepEqual(staged.error, original)
    else assert.equal(staged.error.type, "validation_error")
  }
})

test("conversation tools without a backend callback return paired dependency errors, not invented delivery", async () => {
  for (const [name, args] of [["SendMessage", { conversationId: "B", text: "Hello" }], ["ListConversations", {}]]) {
    const options = await fixture(); await conversation(options, "convA")
    const mock = registryFixture({ extensionCall: { name, arguments: JSON.stringify(args) } })
    await withTimeout(createSessionApi({ ...options, registry: mock.registry }).send(payload(), { push: () => 0 }))
    const result = mock.calls.find(entry => entry.name === "external_tool_result").args.result
    assert.equal(result.value, null); assert.equal(result.error.type, "dependency_error")
    assert.ok(mock.calls.some(entry => entry.name === "approve_tool"))
  }
})
