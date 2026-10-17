import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionApi } from "../dist/session.public.js"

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
function registryFixture({ failing = null, slow = false } = {}) {
  const calls = []
  const contexts = new Map()
  const createContext = (owner) => {
    const existing = contexts.get(owner)
    if (existing) return existing
    const runtimeId = BigInt(contexts.size + 1)
    const context = { owner, runtimeId, sequence: 0n, frames: [], waiting: null, finished: false }
    contexts.set(owner, context)
    return context
  }
  const byId = new Map()
  const emit = (context, source, type, data = {}) => {
    const item = {
      kind: type === "command_finished" ? "command_finished" : "event",
      sequence: ++context.sequence, timestamp_ms: 100n + context.sequence,
      source, level: 2, type, references: [{ type: "conversation_id", value: context.owner }],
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
          model: { id: args.model_id, url: "https://example.test/v1/responses",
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
      if (name === "stream_event") {
        while (!context.frames.length && !context.finished)
          await new Promise(done => { context.waiting = done })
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
      const result = { command_id: args.command_id, state: "completed", result: null }
      if (name === "register_session") {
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
        emit(context, "provider", "started", { phase: "request" })
        emit(context, "provider", "data", { response: "reasoning", raw: "thought" })
        emit(context, "provider", "data", { response: "content", raw: "Hello" })
        emit(context, "sessions_v2", "tool_snapshot", { tool_index: 0, ready: false })
        emit(context, "sessions_v2", "tool_ready", { tool_index: 0 })
      }
      if (name === "request_status") result.result = {
        turn_id: 1n, model_finished: true, tools_seen: 1n, tools_completed: 0n,
        next_tool: { tool_index: 0n, ready: true },
      }
      if (name === "approve_tool") {
        emit(context, "sessions_v2", "tool_result", { tool_index: 0 })
        result.result = {
          turn_id: 1n, model_finished: true, tools_seen: 1n,
          tools_completed: 1n, next_tool: null,
        }
      }
      if (name === "complete_request") {
        emit(context, "sessions_v2", "session_finished")
        result.state = "finished"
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
      return success([{ model_id: "model-A", provider: "openai",
        reasoning_efforts: ["low", "high"] }])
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
    "declare_request", "start_request", "request_status", "approve_tool",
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
  const appended = mock.calls.find(call => call.capability === "database.events" && call.name === "append")
  assert.deepEqual(appended.args.event.data, {
    content: "User says hi", input_id: "input-1", provider: "openai", model_id: "model-A",
  })
  assert.deepEqual(mock.calls.filter(call => call.name === "resolve").map(call => call.capability), [
    "session.runtime", "session.model", "database.events",
  ])
  assert.equal(mock.calls.some(call => call.name === "set_active_model"), false)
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

test("fail-fast if metadata permission mismatches UI selection, before DB append", async () => {
  const options = await fixture()
  await conversation(options, "convA")
  const mock = registryFixture()
  const session = createSessionApi({ ...options, registry: mock.registry })
  await assert.rejects(session.send(payload("convA", "internet_client"), { push: () => 0 }), {
    source: "desktop_session", operation: "check_access", type: "permission_denied",
  })
  assert.equal(mock.calls.some(call => call.name === "append"), false)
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
