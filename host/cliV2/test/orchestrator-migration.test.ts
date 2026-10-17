import { expect, test } from "bun:test"

import { createChatRenderBuffer } from "../../../plugins/tui/src/index.js"
import type { AccessOption } from "../src/lib/access-api.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import type { DatabaseApi, DatabaseSessionCurrent } from "../src/lib/database-api.js"
import type { ModelOption } from "../src/lib/model-api.js"
import type { PreparedSessionConfig, SessionConfigApi } from "../src/lib/session-config-api.js"
import { createChatOrchestrator } from "../src/package/chat-orchestrator.js"
import type { SessionEvent } from "../src/package/session-runner.js"
import type { RuntimeEvent } from "../src/runtime.js"

const models: ModelOption[] = [{
  model_id: "fixture", provider: "openai", credential_signature: "fixture/key",
  name: "Fixture", context_limit: 64000,
}]
const access: AccessOption[] = [{
  id: "read_only", filesystem_access: "read_only", network_access: "none", description: "readonly",
}]

function conversation(): ConversationApi {
  return {
    currentConversation: () => ({
      conversation_id: "conversation", db_path: "fixture", db_file: "conversation.db",
      repository: { path: "fixture", access: "read_only", filesystem_access: "read_only", network_access: "none" },
    }),
    setAccess: async () => { throw new Error("unchanged access must not be rewritten") },
    acquireAccessPending: async () => { throw new Error("Session owns pending") },
    completePendingAccess: async () => { throw new Error("Session owns pending") },
    setErrorHandler: () => {},
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for current Host orchestrator")
    await Bun.sleep(5)
  }
}

function send(orchestrator: ReturnType<typeof createChatOrchestrator>, id = "first") {
  orchestrator.inputBuffer.push({ type: "send", id, text: "new question", items: {
    model_id: "fixture", access: "read_only",
  } })
}

for (const [title, history] of [
  ["a failed previous request", [{ role: "user", content: "previous request that failed" }]],
  ["reasoning-only history", [
    { role: "user", content: "previous question" },
    { role: "assistant", reasoning: "thinking", reasoning_content: "thinking" },
  ]],
] as const) {
  test(`DB projections are forwarded without rewriting or merging (${title})`, async () => {
    const historyMessages: Array<Record<string, unknown>> = history.map((entry) => ({ ...entry }))
    const current: DatabaseSessionCurrent = {
      provider: "openai", model_id: "fixture",
      messages: [{ role: "user", content: "new question" }],
    }
    const order: string[] = []
    let buildHistory: Array<Record<string, unknown>> | undefined
    let buildCurrent: DatabaseSessionCurrent | undefined
    const errors: unknown[] = []
    let seq = 0n
    const database: DatabaseApi = {
      appendUser: async (_dir, _file, event) => {
        order.push("append_user")
        expect(event).toMatchObject({
          type: "user_message", source: "host_cli",
          data: { content: "new question", provider: "openai", model_id: "fixture" },
        })
        return { row_position: ++seq }
      },
      appendEvent: async () => { throw new Error("no provider output") },
      page: async () => ({ events: [], has_older: false, has_newer: false }),
      readMessageBody: async () => { throw new Error("Legacy DB history API must not be used") },
      materializeNormalizedHistory: async () => {
        order.push("materialize")
        return { row_position: seq, message_count: historyMessages.length }
      },
      readNormalizedHistory: async () => {
        order.push("history")
        return { messages: historyMessages }
      },
      readProtocolHistory: async (_dir, _file, endpoint, includeThinking) => {
        order.push("protocol_history")
        expect(endpoint).toBe("https://api.openai.com/v1/responses")
        expect(includeThinking).toBe(true)
        return { input: [{ role: "user", content: "wire" }] }
      },
      getSessionCurrent: async () => { order.push("current"); return current },
    }
    const sessionConfig: SessionConfigApi = {
      build: async (workspace, conversationId, modelId, nextHistory, nextCurrent) => {
        order.push("build")
        expect([workspace, conversationId, modelId]).toEqual(["fixture", "conversation", "fixture"])
        buildHistory = nextHistory as Array<Record<string, unknown>>
        buildCurrent = nextCurrent as DatabaseSessionCurrent
        return {
          repo_json_path: "repo.json",
          model: { id: modelId, url: "https://api.openai.com/v1/responses", credential_signature: "fixture/key" },
          protocol: { registry_path: "registry.json" },
          conversation: { history: nextHistory, current: nextCurrent, context_prompt: "",
            compaction_prompt: "", terminal_owner_id: conversationId,
            conversation_db_path: `${workspace}/${conversationId}` },
          tools: { definitions: [], result_timeout_ms: -1 },
          context: { limit_tokens: 64000, compact_threshold_tokens: 50000 },
          runtime: {
            workspace_path: workspace, runtime_path: "runtimev2.toml", session_timeout_ms: -1,
          },
        } satisfies PreparedSessionConfig
      },
    }
    const orchestrator = createChatOrchestrator({
      workspace: "fixture", conversation: conversation(), database,
      modelApi: { setActiveModel: async (modelId) => {
        expect(modelId).toBe("fixture")
        order.push("model")
      } },
      models, activeModelId: "fixture", accessOptions: access,
      renderBuffer: createChatRenderBuffer(), sessionConfig,
      runSession: async (config) => {
        order.push("session")
        expect(config.conversation.history).toBe(historyMessages)
        expect(config.conversation.current).toBe(current)
      },
      onError: (value) => errors.push(value),
    })
    send(orchestrator)
    await until(() => order.includes("session") || errors.length > 0)
    expect(errors).toEqual([])
    expect(buildHistory).toBe(historyMessages)
    expect(buildCurrent).toBe(current)
    expect(order).toEqual([
      "model", "append_user", "materialize", "history", "current", "build",
      "protocol_history", "session",
    ])
  })
}

test("Host persists Session snapshots in order even when the first DB append is blocked", async () => {
  const gate = deferred()
  const firstAppend = deferred()
  const saved: RuntimeEvent[] = []
  const appendedTypes: string[] = []
  const errors: unknown[] = []
  let seq = 0n
  const database: DatabaseApi = {
    appendUser: async (_dir, _file, event) => {
      event.row_position = ++seq
      saved.push(event)
      return { row_position: event.row_position }
    },
    appendEvent: async (_dir, _file, event) => {
      appendedTypes.push(event.type)
      if (event.type === "reasoning_snapshot") {
        firstAppend.resolve()
        await gate.promise
      }
      event.row_position = ++seq
      saved.push(event)
      return { row_position: event.row_position }
    },
    page: async (_dir, _file, before, limit = 120, after) => ({
      events: saved.filter((entry) => (before === undefined || entry.row_position! < before)
        && (after === undefined || entry.row_position! > after)).slice(-limit),
      has_older: false, has_newer: false,
    }),
    readMessageBody: async () => ({ messages: [] }),
    materializeNormalizedHistory: async () => ({ row_position: seq, message_count: 0 }),
    readNormalizedHistory: async () => ({ messages: [] }),
    readProtocolHistory: async () => ({ input: [] }),
    getSessionCurrent: async () => ({ provider: "openai", model_id: "fixture", messages: [
      { role: "user", content: "new question" },
    ] }),
  }
  const event = (sequence: number, type: string, data: unknown): SessionEvent => ({
    sequence, timestamp_ms: sequence, source: "provider", level: 2, type,
    references: [{ type: "stream_id", value: "request" }], data,
  })
  const sessionFinished = deferred()
  const orchestrator = createChatOrchestrator({
    workspace: "fixture", conversation: conversation(), database,
    modelApi: { setActiveModel: async () => {} }, models, activeModelId: "fixture",
    accessOptions: access, renderBuffer: createChatRenderBuffer(),
    sessionConfig: { build: async () => ({
      model: { id: "fixture", url: "https://api.openai.com/v1/responses", credential_signature: "fixture" },
      protocol: { registry_path: "registry.json" },
    } as PreparedSessionConfig) },
    runSession: async (_config, buffer) => {
      buffer.push(
        event(1, "reasoning_snapshot", { phase: "request", reasoning: "thought" }),
        event(2, "content_snapshot", { phase: "request", content: "answer" }),
      )
      sessionFinished.resolve()
    },
    onError: (error) => errors.push(error),
  })
  send(orchestrator)
  await firstAppend.promise
  await sessionFinished.promise
  expect(appendedTypes).toEqual(["reasoning_snapshot"])
  expect(saved.map((item) => item.type)).toEqual(["user_message"])
  gate.resolve()
  await until(() => saved.length === 3 || errors.length > 0)
  expect(errors).toEqual([])
  expect(appendedTypes).toEqual(["reasoning_snapshot", "content_snapshot"])
  expect(saved.map((item) => item.type)).toEqual([
    "user_message", "reasoning_snapshot", "content_snapshot",
  ])
})

test("Host persists a completed native Responses item verbatim but not streaming deltas", async () => {
  const saved: RuntimeEvent[] = []
  const errors: unknown[] = []
  let position = 0n
  const add = async (event: RuntimeEvent) => {
    event.row_position = ++position
    saved.push(event)
    return { row_position: position }
  }
  const database: DatabaseApi = {
    appendUser: async (_dir, _file, event) => add(event),
    appendEvent: async (_dir, _file, event) => add(event),
    materializeNormalizedHistory: async () => ({ row_position: position, message_count: 0 }),
    readNormalizedHistory: async () => ({ messages: [] }),
    readProtocolHistory: async () => ({ input: [] }),
    readMessageBody: async () => { throw new Error("Legacy history must not be used") },
    getSessionCurrent: async () => ({ model_id: "fixture", messages: [{ role: "user", content: "hello" }] }),
    page: async () => ({ events: saved, has_older: false, has_newer: false }),
  }
  const native = {
    type: "response.output_item.done",
    output_index: 0,
    item: { id: "fc_1", type: "function_call", call_id: "call_1",
      name: "read", arguments: "{}", status: "completed" },
  }
  const sendEvent = (sequence: number, raw: object): SessionEvent => ({
    source: "provider", type: "data", level: 2, sequence, timestamp_ms: sequence,
    references: [{ type: "stream_id", value: "provider-1" }],
    data: { phase: "request", raw: JSON.stringify(raw) },
  })
  const orchestrator = createChatOrchestrator({
    workspace: "fixture", conversation: conversation(), database,
    modelApi: { setActiveModel: async () => {} }, models, activeModelId: "fixture",
    accessOptions: access, renderBuffer: createChatRenderBuffer(),
    sessionConfig: { build: async () => ({
      model: { url: "https://nano-gpt.com/api/v1/responses" },
      protocol: { registry_path: "registry.json" },
    } as PreparedSessionConfig) },
    runSession: async (_config, buffer) => {
      buffer.push(sendEvent(1, { type: "response.output_text.delta", delta: "partial" }))
      buffer.push(sendEvent(2, native))
    },
    onError: error => errors.push(error),
  })
  send(orchestrator)
  await until(() => saved.some(event => event.type === "protocol_snapshot") || errors.length > 0)
  expect(errors).toEqual([])
  expect(saved.map(event => event.type)).toEqual(["user_message", "protocol_snapshot"])
  expect(saved[1]!.source).toBe("provider")
  expect(saved[1]!.data).toEqual(native)
})
