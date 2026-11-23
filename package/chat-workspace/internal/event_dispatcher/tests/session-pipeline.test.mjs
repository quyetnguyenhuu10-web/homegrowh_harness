import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createSessionApi } from "../../session/dist/session.public.js"
import { normalize_error } from "../../../../error_contract/error.mjs"
import { createToolEventDispatcher } from "../dist/dispatcher.public.js"
import { createConversationStore } from "../../../../../lib/conversation-store/dist/index.js"

test("public Session send feeds the dispatcher buffer and real DB without dropping control events", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-session-dispatch-"))
  const workspace = join(root, "repo"), directory = join(root, "db", "repo", "a")
  await mkdir(workspace)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "repo.json"), JSON.stringify({ conversation_id: "a", repository: {
    path: workspace, access: "none", filesystem_access: "read_write", network_access: "none",
  } }))
  const document = JSON.parse(await readFile(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  const database = createConversationStore()
  let historyReadCalls = 0
  const dispatcher = createToolEventDispatcher({ document, autoDispatch: false, database,
    locateConversation: () => ({ directory, file: "conversation.db" }) })
  const success = value => ({ value, error: null })
  const frames = []; let wake, sequence = 0n, approved = false
  const emit = (source, type, data) => {
    frames.push({ kind: "event", sequence: ++sequence, timestamp_ms: 100n + sequence,
      source, type, level: 2, references: [], data })
    wake?.(); wake = null
  }
  const session = { async invoke(name, input) {
    if (name === "build_session_config") return success({
      model: { url: "https://api.openai.com/v1/chat/completions" }, runtime: {}, conversation: {},
      protocol: { registry_path: fileURLToPath(new URL("../../../../../configs/model_protocol.json", import.meta.url)) },
      tools: { definitions: [], result_timeout_ms: 100 },
      context: { limit_tokens: 1000, compact_threshold_tokens: 700 },
    })
    if (name === "open_persistent_runtime") {
      emit("session_runtime", "ready", { protocol_version: 4 })
      return success({ runtime_id: 1n, next_command_id: 1n })
    }
    if (name === "parse_event") return success(input.raw)
    if (name === "stream_event") {
      while (!frames.length) await new Promise(resolve => { wake = resolve })
      return success(frames.shift())
    }
    if (name === "release_persistent_runtime") return success({ released: true })
    const status = () => ({ turn_id: 1n, model_finished: true, tools_seen: 1n,
      tools_completed: approved ? 1n : 0n, next_tool: approved ? null : { tool_index: 0n, ready: true } })
    if (name === "start_request") emit("sessions_v2", "tool_snapshot", { turn_id: 1, tool_index: 0, ready: true,
      tool_call: { id: "call", type: "function", function: { name: "read", arguments: '{"filePath":"a.ts"}' } } })
    if (name === "approve_tool") {
      approved = true
      emit("sessions_v2", "tool_result", { call_id: "call", result: { role: "tool", tool_call_id: "call", content: '{"ok":true,"value":{"output":"done"}}' } })
    }
    emit("session_runtime", "command_finished", { command: name, command_id: input.command_id })
    return success({ command_id: input.command_id, state: name === "complete_request" ? "finished" : "completed",
      result: name === "request_status" || name === "approve_tool" ? status()
        : name === "runtime_terminals" ? [] : null })
  } }
  const api = createSessionApi({ normalize_error, registry: { async resolve(capability) {
    return success(capability === "session.runtime" ? session : capability === "database.events" ? {
      async invoke(name, input) {
        if (name === "read_normalized_history_all") historyReadCalls++
        return database.invoke(name, input)
      },
    }
      : { async invoke() { return success([{ model_id: "m", provider: "test", reasoning_efforts: [] }]) } })
  } }, workspace_path: workspace, runtime_config_path: join(root, "runtime.toml"),
    tool_execution: { endpoint: "test-root-local-hub", address: "tool.execution", policy: {
      workspace_path: workspace, runtime_path: join(root, "runtime.toml"),
      workspace_mode: "workspace_rw_deny", network_access: "none",
      workspace_read_only: false, host_loopback: false,
      filesystem_permissions: [], tool_result_timeout_ms: 100,
    } },
    session_current: { provider: "test", model_id: "m",
      messages: [{ role: "user", content: "read file" }] },
    history_bootstrap: { messages: [] },
    protocol_registry_path: fileURLToPath(new URL("../../../../../configs/model_protocol.json", import.meta.url)),
    conversation_db_directory: join(root, "db"),
  })
  try {
    const buffer = dispatcher.sessionBuffer("a", "send-1")
    await api.send({ type: "send", id: "input", text: "read file", conversation_id: "a", items: { model_id: "m" } }, buffer)
    dispatcher.sessionFinished("a", "send-1")
    await dispatcher.flush("a")
    assert.equal(dispatcher.rows("a")[0].lifecycle.status, "completed")
    const stored = await database.invoke("read_all", { directory, file: "conversation.db" })
    assert.equal(stored.error, null)
    const events = stored.value
    assert.equal(events[0].type, "user_message")
    assert.equal(historyReadCalls, 0, "RAM bootstrap must not ask DB to supply warm Session history")
    assert.ok(events.some(e => e.type === "ready"))
    assert.ok(events.some(e => e.type === "tool_result"))
    assert.ok(events.some(e => e.type === "command_finished" && e.data.command === "close"))
    assert.equal(buffer.readBatch().events.length, 0)
  } finally { await dispatcher.dispose(); await rm(root, { recursive: true, force: true }) }
})
