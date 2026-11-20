import { expect, test } from "bun:test"

import { createChatRenderBuffer } from "../../tui/src/index.js"
import type { AccessOption } from "../src/lib/access-api.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import type { DatabaseApi } from "../src/lib/database-api.contract.js"
import type { ModelApi, ModelOption } from "../src/lib/model-api.js"
import type { PreparedSessionConfig, SessionConfigApi } from "../src/lib/session-config-api.js"
import { createChatOrchestrator } from "../src/package/host_chat.public.js"
import type { SessionEvent, SessionEventBuffer } from "../src/package/host_chat.public.js"
import type { RuntimeEvent } from "../src/runtime.js"

function event(
  sequence: number,
  source: string,
  type: string,
  data: unknown,
  phaseStream = "request-stream",
): SessionEvent {
  return {
    sequence,
    timestamp_ms: sequence,
    source,
    level: 2,
    type,
    references: [{ type: "stream_id", value: phaseStream }],
    data,
  }
}

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= end) throw new Error("timed out waiting for orchestrator")
    await Bun.sleep(5)
  }
}

test("orchestrator persists selected session snapshots event-driven through DB", async () => {
  const order: string[] = []
  const events: RuntimeEvent[] = []
  let row = 0n

  const conversation = {
    currentConversation: () => ({
      conversation_id: "conversation-1",
      db_path: "fixture",
      db_file: "conversation.db",
      repository: {
        path: "D:/repo",
        access: "approval_required" as const,
        filesystem_access: "read_write" as const,
        network_access: "none" as const,
      },
    }),
    setAccess: async () => { order.push("set_access") },
    acquireAccessPending: async () => { throw new Error("not used") },
    completePendingAccess: async () => { throw new Error("not used") },
    setErrorHandler: () => {},
  } satisfies ConversationApi

  const database = {
    async appendEvent(_directory, _file, value) {
      order.push(`append:${value.type}`)
      value.row_position = ++row
      events.push(value)
      return { row_position: value.row_position }
    },
    async appendUser(_directory, _file, value) {
      order.push("append:user_message")
      value.row_position = ++row
      events.push(value)
      return { row_position: value.row_position }
    },
    async readMessageBody() {
      throw new Error("Legacy history reader must not be used")
    },
    async materializeNormalizedHistory() {
      order.push("materialize")
      return { row_position: row, message_count: 1 }
    },
    async readNormalizedHistory() {
      order.push("history")
      return { messages: [{ role: "user", content: "old" }] }
    },
    async readProtocolHistory() {
      order.push("protocol_history")
      return { messages: [{ role: "user", content: "old" }] }
    },
    async getSessionCurrent() {
      order.push("session_current")
      return {
        provider: "openai",
        model_id: "fixture-model",
        messages: [{ role: "user", content: "hello" }],
      }
    },
    async page(_directory, _file, before, limit = 120, after) {
      const withRows = events.filter((item) => item.row_position !== undefined)
      if (after !== undefined) {
        const candidates = withRows.filter((item) => BigInt(item.row_position!) > after)
        return {
          events: candidates.slice(0, limit),
          has_older: true,
          has_newer: candidates.length > limit,
        }
      }
      const candidates = before === undefined
        ? withRows
        : withRows.filter((item) => BigInt(item.row_position!) < before)
      const selected = candidates.slice(-limit)
      return {
        events: selected,
        has_older: candidates.length > selected.length,
        has_newer: before !== undefined,
      }
    },
  } satisfies DatabaseApi

  const modelApi = {
    async setActiveModel(modelId: string, reasoningEffort: string | null) {
      expect(reasoningEffort).toBe("high")
      order.push(`set_active_model:${modelId}`)
    },
  } satisfies Pick<ModelApi, "setActiveModel">

  const prepared: PreparedSessionConfig = {
    repo_json_path: "D:/db/repo.json",
    model: { id: "fixture-model", url: "https://example.invalid", credential_signature: "fixture-key" },
    protocol: { registry_path: "D:/protocol.json" },
    conversation: { history: [], current: {}, context_prompt: "", compaction_prompt: "compact",
      terminal_owner_id: "conversation-1", conversation_db_path: "D:/db/conversation-1" },
    tools: { definitions: [], result_timeout_ms: 1000 },
    context: { limit_tokens: 1000, compact_threshold_tokens: 800 },
    runtime: {
      session_timeout_ms: 1000, workspace_path: "D:/repo", runtime_path: "D:/runtimev2.toml",
    },
  }
  const sessionConfig = {
    async build(workspace, conversationId, modelId, history, current, reasoningEffort) {
      order.push("build_config")
      expect(workspace).toBe("D:/repo")
      expect(conversationId).toBe("conversation-1")
      expect(modelId).toBe("fixture-model")
      expect(history).toEqual([{ role: "user", content: "old" }])
      expect(current).toMatchObject({ model_id: "fixture-model" })
      expect(reasoningEffort).toBe("high")
      return {
        ...prepared,
        model: { ...prepared.model, reasoning_effort: reasoningEffort },
        conversation: { ...prepared.conversation, history, current },
      }
    },
  } satisfies SessionConfigApi

  const startedAt = Date.now() - 17000
  let releaseReasoning!: () => void
  const reasoningGate = new Promise<void>((resolve) => { releaseReasoning = resolve })
  let releaseSummary!: () => void
  const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve })
  let releaseSummaryFinished!: () => void
  const summaryFinishedGate = new Promise<void>((resolve) => { releaseSummaryFinished = resolve })
  const runSession = async (_config: PreparedSessionConfig, buffer: SessionEventBuffer) => {
    expect(_config.model.reasoning_effort).toBe("high")
    order.push("run_session")
    buffer.push(
      { ...event(1, "sessions_v2", "request_start", { turn_id: 1 }), timestamp_ms: startedAt },
      { ...event(2, "provider", "data", {
        phase: "request",
        response: "reasoning",
        raw: JSON.stringify({ choices: [{ delta: { reasoning_content: "think" } }] }),
      }), timestamp_ms: startedAt + 8100 },
    )
    await reasoningGate
    buffer.push(
      { ...event(3, "provider", "reasoning_snapshot", { phase: "request", reasoning: "think" }), timestamp_ms: startedAt + 8450 },
      event(4, "provider", "data", {
        phase: "request",
        response: "tool",
        raw: JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }),
      }),
      event(5, "sessions_v2", "tool_snapshot", {
        turn_id: 1,
        tool_index: 0,
        ready: true,
        tool_call: {
          id: "call-1",
          type: "function",
          function: { name: "glob", arguments: JSON.stringify({ pattern: "*.ts" }) },
        },
      }),
      event(6, "provider", "data", {
        phase: "request",
        response: "content",
        raw: JSON.stringify({ choices: [{ delta: { content: "reply" } }] }),
      }),
      event(7, "provider", "content_snapshot", { phase: "request", content: "reply" }),
      event(8, "sessions_v2", "tool_result", {
        call_id: "call-1",
        result: {
          role: "tool",
          tool_call_id: "call-1",
          content: JSON.stringify({
            version: 1,
            call_id: "call-1",
            results: [{ ok: true, value: { output: "a.ts", metadata: { count: 1, truncated: false } }, error: null }],
          }),
        },
      }),
      { ...event(9, "provider", "started", { phase: "summary" }, "summary-stream"), timestamp_ms: startedAt + 9000 },
    )
    await summaryGate
    buffer.push(
      { ...event(10, "provider", "summary_snapshot", { phase: "summary", content: "summary" }, "summary-stream"), timestamp_ms: startedAt + 12300 },
    )
    await summaryFinishedGate
    buffer.push(
      event(11, "provider", "finished", { phase: "summary" }, "summary-stream"),
      event(12, "sessions_v2", "context_usage", { used: 42000, limit: 999999 }),
      event(13, "sessions_v2", "session_finished", { turn_id: 1 }),
    )
  }

  const models: ModelOption[] = [{
    provider: "openai",
    model_id: "fixture-model",
    name: "Fixture",
    credential_signature: "fixture-key",
    context_limit: 128000,
    reasoning_efforts: ["low", "medium", "high"],
    reasoning_effort: "medium",
  }]
  const accessOptions: AccessOption[] = [{
    id: "full_access",
    filesystem_access: "read_write",
    network_access: "internet_client",
    description: "fixture full access",
  }]
  const errors: unknown[] = []
  const renderBuffer = createChatRenderBuffer()
  const orchestrator = createChatOrchestrator({
    workspace: "D:/repo",
    conversation,
    database,
    modelApi,
    models,
    activeModelId: "fixture-model",
    accessOptions,
    renderBuffer,
    sessionConfig,
    runSession,
    onError: (error) => errors.push(error),
  })
  const activities: string[] = []
  orchestrator.activityBuffer.subscribe((value) => activities.push(value))
  const contextUsage: Array<{ used: number | null; limit: number }> = []
  orchestrator.contextUsageBuffer.subscribe((value) => contextUsage.push(value))

  orchestrator.inputBuffer.push({
    type: "send",
    id: "input-1",
    text: "hello",
    items: { model_id: "fixture-model", access: "full_access", reasoning_effort: "high" },
  })

  expect(orchestrator.activityBuffer.value()).toBe("Đang suy nghĩ")
  expect(order).toEqual([])

  await until(() => events.some((item) => item.type === "reasoning_started"))
  expect(events.some((item) => item.type === "reasoning_snapshot")).toBe(false)
  expect(renderBuffer.snapshot().filter((item) => item.type === "thinking")).toEqual([])
  releaseReasoning()

  await until(() => renderBuffer.snapshot().some((item) => item.type === "thinking"))
  expect(renderBuffer.snapshot().filter((item) => item.type === "thinking")).toMatchObject([
    { id: "db-row-4", content: "think", seconds: 8 },
  ])

  await until(() => renderBuffer.snapshot().some((item) => item.type === "tool"
    && item.name === "summary" && item.payload.status === "running"))
  expect(events.some((item) => item.type === "summary_snapshot")).toBe(false)
  expect(renderBuffer.snapshot().filter((item) => item.type === "tool" && item.name === "summary")).toMatchObject([
    { id: "db-row-8", payload: { status: "running", startedAtMs: startedAt + 9000 } },
  ])

  releaseSummary()

  await until(() => renderBuffer.snapshot().some((item) => item.type === "tool"
    && item.name === "summary" && item.payload.status === "completed"))
  expect(events.some((item) => item.type === "finished")).toBe(false)
  releaseSummaryFinished()

  await until(() => events.length === 10 && orchestrator.activityBuffer.value() === "")
  expect(errors).toEqual([])
  expect(order[0]).toBe("set_active_model:fixture-model")
  expect(order.indexOf("set_active_model:fixture-model")).toBeLessThan(order.indexOf("set_access"))
  expect(order.indexOf("set_access")).toBeLessThan(order.indexOf("append:user_message"))
  expect(order.indexOf("append:user_message")).toBeLessThan(order.indexOf("materialize"))
  expect(order.indexOf("materialize")).toBeLessThan(order.indexOf("history"))
  expect(order.indexOf("append:user_message")).toBeLessThan(order.indexOf("history"))
  expect(order.indexOf("append:user_message")).toBeLessThan(order.indexOf("session_current"))
  expect(order.indexOf("history")).toBeLessThan(order.indexOf("build_config"))
  expect(order.indexOf("session_current")).toBeLessThan(order.indexOf("build_config"))
  expect(order.indexOf("build_config")).toBeLessThan(order.indexOf("protocol_history"))
  expect(order.indexOf("protocol_history")).toBeLessThan(order.indexOf("run_session"))
  expect(order.indexOf("build_config")).toBeLessThan(order.indexOf("run_session"))

  expect(events.map((item) => item.type)).toEqual([
    "user_message",
    "reasoning_started",
    "reasoning_stopped",
    "reasoning_snapshot",
    "tool_snapshot",
    "content_snapshot",
    "tool_result",
    "started",
    "summary_snapshot",
    "finished",
  ])
  expect(renderBuffer.snapshot().some((item) => item.type === "thinking")).toBe(true)
  expect(events.find((item) => item.type === "reasoning_snapshot")?.data).toMatchObject({ seconds: 8 })
  expect(renderBuffer.snapshot().some((item) => item.type === "reply")).toBe(true)
  expect(renderBuffer.snapshot().some((item) => item.type === "tool" && item.name === "glob")).toBe(true)
  expect(renderBuffer.snapshot().some((item) => item.type === "tool" && item.name === "summary")).toBe(true)
  expect(events.find((item) => item.type === "summary_snapshot")?.data).toMatchObject({ seconds: 3 })
  expect(renderBuffer.snapshot().filter((item) => item.type === "tool" && item.name === "summary")).toMatchObject([
    { payload: { status: "completed", seconds: 3 } },
  ])
  expect(activities).toEqual([
    "Đang suy nghĩ",
    "Đang dùng công cụ",
    "Đang trả lời",
    "",
  ])
  expect(contextUsage).toEqual([{ used: 42000, limit: 128000 }])
  expect(orchestrator.contextUsageBuffer.value()).toEqual({ used: 42000, limit: 128000 })
})

test("summary started stops the active Thinking clock before any tool, reply, or reasoning snapshot", async () => {
  const persisted: RuntimeEvent[] = []
  let row = 0n
  const startedAt = Date.now() - 4000
  const append = async (value: RuntimeEvent) => {
    value.row_position = ++row
    persisted.push(value)
    return { row_position: row }
  }
  const database = {
    async appendUser(_directory: string, _file: string, value: RuntimeEvent) { return append(value) },
    async appendEvent(_directory: string, _file: string, value: RuntimeEvent) { return append(value) },
    async readMessageBody() { return { messages: [] } },
    async materializeNormalizedHistory() { return { row_position: row, message_count: 0 } },
    async readNormalizedHistory() { return { messages: [] } },
    async readProtocolHistory() { return { input: [] } },
    async getSessionCurrent() { return { provider: "openai", model_id: "fixture-model", messages: [] } },
    async page(_directory: string, _file: string, before?: bigint, limit = 120, after?: bigint) {
      const candidates = persisted.filter((entry) => entry.row_position !== undefined
        && (before === undefined || BigInt(entry.row_position) < before)
        && (after === undefined || BigInt(entry.row_position) > after))
      const events = before === undefined && after === undefined
        ? candidates.slice(-limit) : candidates.slice(0, limit)
      return { events, has_older: false, has_newer: false }
    },
  } satisfies DatabaseApi

  let finishSummary!: () => void
  const summaryGate = new Promise<void>((resolve) => { finishSummary = resolve })
  const runSession = async (_config: PreparedSessionConfig, buffer: SessionEventBuffer) => {
    buffer.push(
      { ...event(1, "provider", "data", {
        phase: "request", response: "reasoning",
        raw: JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" } }] }),
      }, "request-stream"), timestamp_ms: startedAt + 100 },
      { ...event(2, "provider", "started", { phase: "summary", started_at_ms: startedAt - 197_800 }, "summary-stream"), timestamp_ms: startedAt + 2200 },
    )
    await summaryGate
    buffer.push(
      { ...event(3, "provider", "reasoning_snapshot", { phase: "request", reasoning: "finished thinking" }, "request-stream"), timestamp_ms: startedAt + 3500 },
      { ...event(4, "provider", "summary_snapshot", { phase: "summary", content: "compacted", duration_ms: 200_450 }, "summary-stream"), timestamp_ms: startedAt + 5200 },
      event(5, "sessions_v2", "session_finished", { turn_id: 1 }),
    )
  }
  const renderBuffer = createChatRenderBuffer()
  const errors: unknown[] = []
  const orchestrator = createChatOrchestrator({
    workspace: "D:/repo",
    conversation: {
      currentConversation: () => ({ conversation_id: "convo", db_path: "fixture", db_file: "conversation.db",
        repository: { path: "D:/repo", access: "read_only" as const,
          filesystem_access: "read_only" as const, network_access: "none" as const } }),
      setAccess: async () => { throw new Error("access should not change") },
      acquireAccessPending: async () => { throw new Error("not used") },
      completePendingAccess: async () => { throw new Error("not used") },
      setErrorHandler: () => {},
    },
    database,
    modelApi: { setActiveModel: async () => {} },
    models: [{ provider: "openai", model_id: "fixture-model", name: "Fixture", credential_signature: "key", context_limit: 128000 }],
    activeModelId: "fixture-model",
    accessOptions: [{ id: "read_only", filesystem_access: "read_only", network_access: "none", description: "Read only" }],
    renderBuffer,
    sessionConfig: { build: async () => ({
      model: { url: "https://api.openai.com/v1/responses" },
      protocol: { include_thinking_in_history: true },
    } as PreparedSessionConfig) },
    runSession,
    onError: (error) => errors.push(error),
  })

  orchestrator.inputBuffer.push({ type: "send", id: "send-1", text: "compact",
    items: { model_id: "fixture-model", access: "read_only" } })

  await until(() => renderBuffer.snapshot().some((item) => item.type === "tool"
    && item.name === "summary" && item.payload.status === "running"))
  expect(persisted.map((item) => item.type)).toEqual([
    "user_message", "reasoning_started", "reasoning_stopped", "started",
  ])
  expect(persisted.find((item) => item.type === "reasoning_stopped")?.data).toMatchObject({ seconds: 2 })
  expect(renderBuffer.snapshot().filter((item) => item.type === "thinking")).toEqual([])
  expect(persisted.some((item) => item.type === "tool_snapshot" || item.type === "content_snapshot")).toBe(false)

  finishSummary()
  await until(() => persisted.some((item) => item.type === "summary_snapshot")
    && orchestrator.activityBuffer.value() === "")
  expect(persisted.find((item) => item.type === "summary_snapshot")?.data).toMatchObject({
    duration_ms: 200_450, seconds: 200,
  })
  expect(renderBuffer.snapshot().find((item) => item.type === "tool" && item.name === "summary"))
    .toMatchObject({ payload: { status: "completed", seconds: 200 } })
  expect(renderBuffer.snapshot().filter((item) => item.type === "thinking")).toMatchObject([
    { id: "db-row-5", seconds: 2, content: "finished thinking" },
  ])
  expect(persisted.find((item) => item.type === "reasoning_snapshot")?.data).toMatchObject({ seconds: 2 })
  expect(errors).toEqual([])
})

test("pre-request compaction is excluded from Thinking, but the provider wait after compaction is included", async () => {
  const persisted: RuntimeEvent[] = []
  let row = 0n
  const append = async (value: RuntimeEvent) => {
    value.row_position = ++row
    persisted.push(value)
    return { row_position: row }
  }
  const database: DatabaseApi = {
    appendUser: async (_dir, _file, value) => append(value),
    appendEvent: async (_dir, _file, value) => append(value),
    readMessageBody: async () => ({ messages: [] }),
    materializeNormalizedHistory: async () => ({ row_position: row, message_count: 0 }),
    readNormalizedHistory: async () => ({ messages: [] }),
    readProtocolHistory: async () => ({ input: [] }),
    getSessionCurrent: async () => ({ provider: "openai", model_id: "fixture-model", messages: [] }),
    page: async (_dir, _file, before, limit = 120, after) => {
      const candidates = persisted.filter((entry) => entry.row_position !== undefined
        && (before === undefined || entry.row_position < before)
        && (after === undefined || entry.row_position > after))
      return { events: before === undefined && after === undefined
        ? candidates.slice(-limit) : candidates.slice(0, limit), has_older: false, has_newer: false }
    },
  }
  const startedAt = Date.now() - 14000
  const renderBuffer = createChatRenderBuffer()
  const errors: unknown[] = []
  const orchestrator = createChatOrchestrator({
    workspace: "D:/repo",
    conversation: {
      currentConversation: () => ({ conversation_id: "convo", db_path: "fixture", db_file: "conversation.db",
        repository: { path: "D:/repo", access: "read_only", filesystem_access: "read_only", network_access: "none" } }),
      setAccess: async () => {}, acquireAccessPending: async () => {}, completePendingAccess: async () => {},
      setErrorHandler: () => {},
    } as unknown as ConversationApi,
    database,
    modelApi: { setActiveModel: async () => {} },
    models: [{ provider: "openai", model_id: "fixture-model", name: "Fixture", credential_signature: "key", context_limit: 128000 }],
    activeModelId: "fixture-model",
    accessOptions: [{ id: "read_only", filesystem_access: "read_only", network_access: "none", description: "Read only" }],
    renderBuffer,
    sessionConfig: { build: async () => ({
      model: { url: "https://api.openai.com/v1/responses" },
      protocol: { include_thinking_in_history: true },
    } as PreparedSessionConfig) },
    runSession: async (_config, buffer) => {
      buffer.push(
        { ...event(1, "sessions_v2", "request_start", { turn_id: 1 }), timestamp_ms: startedAt },
        { ...event(2, "provider", "started", { phase: "summary" }), timestamp_ms: startedAt + 200 },
        { ...event(3, "provider", "summary_snapshot", { phase: "summary", content: "compacted" }), timestamp_ms: startedAt + 5200 },
        { ...event(4, "provider", "finished", { phase: "summary" }), timestamp_ms: startedAt + 5500 },
        { ...event(5, "provider", "data", { phase: "request", response: "reasoning", raw: "{}" }), timestamp_ms: startedAt + 8900 },
        { ...event(6, "provider", "reasoning_snapshot", { phase: "request", reasoning: "late reasoning" }), timestamp_ms: startedAt + 8950 },
        { ...event(7, "provider", "finished", { phase: "request" }), timestamp_ms: startedAt + 9000 },
        event(8, "sessions_v2", "session_finished", { turn_id: 1 }),
      )
    },
    onError: (error) => errors.push(error),
  })

  orchestrator.inputBuffer.push({ type: "send", id: "send-1", text: "compact",
    items: { model_id: "fixture-model", access: "read_only" } })
  await until(() => renderBuffer.snapshot().some((item) => item.type === "thinking")
    && orchestrator.activityBuffer.value() === "")
  expect(persisted.find((item) => item.type === "reasoning_started")?.data)
    .toMatchObject({ started_at_ms: startedAt + 5500 })
  expect(persisted.find((item) => item.type === "reasoning_snapshot")?.data).toMatchObject({ seconds: 3 })
  expect(renderBuffer.snapshot().find((item) => item.type === "thinking")).toMatchObject({ seconds: 3 })
  expect(renderBuffer.snapshot().find((item) => item.type === "tool" && item.name === "summary"))
    .toMatchObject({ payload: { status: "completed", seconds: 5 } })
  expect(errors).toEqual([])
})

test("Send persists the selected model and repository access before DB append and session execution", async () => {
  const order: string[] = []
  let releaseModel!: () => void
  let releaseAccess!: () => void
  const modelSaved = new Promise<void>((resolve) => { releaseModel = resolve })
  const accessSaved = new Promise<void>((resolve) => { releaseAccess = resolve })
  let persistedModel = "old-model"
  const repository = {
    path: "D:/repo",
    access: "approval_required" as "approval_required" | "full_access" | "read_only",
    filesystem_access: "read_write" as "read_write" | "read_only",
    network_access: "none" as "none" | "internet_client",
  }
  const conversation = {
    currentConversation: () => ({ conversation_id: "convo", db_path: "fixture", db_file: "conversation.db", repository }),
    async setAccess(access: AccessOption) {
      order.push("write_repo_json")
      await accessSaved
      repository.access = access.id as typeof repository.access
      repository.filesystem_access = access.filesystem_access
      repository.network_access = access.network_access
    },
    acquireAccessPending: async () => { throw new Error("not used") },
    completePendingAccess: async () => { throw new Error("not used") },
    setErrorHandler: () => {},
  } satisfies ConversationApi
  const database = {
    async appendUser(_directory: string, _file: string, value: RuntimeEvent) {
      order.push("append_user")
      value.row_position = 1n
      return { row_position: 1n }
    },
    async appendEvent() { return { row_position: 2n } },
    async page() { return { events: [], has_older: false, has_newer: false } },
    async readMessageBody() { return { messages: [] } },
    async materializeNormalizedHistory() {
      order.push("materialize")
      return { row_position: 1n, message_count: 0 }
    },
    async readNormalizedHistory() {
      order.push("read_normalized")
      return { messages: [] }
    },
    async readProtocolHistory() {
      order.push("read_protocol")
      return { messages: [] }
    },
    async getSessionCurrent() {
      order.push("read_session_current")
      return { provider: "deepseek", model_id: "selected-model", messages: [] }
    },
  } satisfies DatabaseApi
  const models: ModelOption[] = [
    { provider: "openai", model_id: "old-model", name: "Old", credential_signature: "old", context_limit: 10000 },
    { provider: "deepseek", model_id: "selected-model", name: "Selected", credential_signature: "selected", context_limit: 64000 },
  ]
  const orchestrator = createChatOrchestrator({
    workspace: "D:/repo",
    conversation,
    database,
    modelApi: {
      async setActiveModel(modelId, effort) {
        expect(effort).toBeNull()
        order.push("write_settings_toml")
        await modelSaved
        persistedModel = modelId
      },
    },
    models,
    activeModelId: "old-model",
    accessOptions: [{ id: "read_only", filesystem_access: "read_only", network_access: "none", description: "Read only" }],
    renderBuffer: createChatRenderBuffer(),
    sessionConfig: {
      async build(_workspace, _conversationId, modelId) {
        order.push("build_session")
        expect(modelId).toBe("selected-model")
        expect(persistedModel).toBe("selected-model")
        expect(repository).toMatchObject({ access: "read_only", filesystem_access: "read_only", network_access: "none" })
        return {
          model: { url: "https://api.deepseek.com/chat/completions" },
          protocol: { include_thinking_in_history: true },
        } as PreparedSessionConfig
      },
    },
    runSession: async () => { order.push("run_session") },
  })

  orchestrator.inputBuffer.push({
    type: "send", id: "send-1", text: "hello",
    items: { model_id: "selected-model", access: "read_only" },
  })
  await until(() => order.includes("write_settings_toml"))
  expect(order).toEqual(["write_settings_toml"])

  releaseModel()
  await until(() => order.includes("write_repo_json"))
  expect(order).toEqual(["write_settings_toml", "write_repo_json"])

  releaseAccess()
  await until(() => order.includes("run_session"))
  expect(order).toEqual([
    "write_settings_toml", "write_repo_json", "append_user",
    "materialize", "read_normalized", "read_session_current",
    "build_session", "read_protocol", "run_session",
  ])
  expect(orchestrator.contextUsageBuffer.value().limit).toBe(64000)
})

for (const failedOperation of ["model", "access"] as const) {
  test(`Send never starts a session when ${failedOperation} persistence fails`, async () => {
    const order: string[] = []
    const errors: unknown[] = []
    const repository = { path: "D:/repo", access: "approval_required" as const,
      filesystem_access: "read_write" as const, network_access: "none" as const }
    const orchestrator = createChatOrchestrator({
      workspace: "D:/repo",
      conversation: {
        currentConversation: () => ({ conversation_id: "convo", db_path: "fixture", db_file: "conversation.db", repository }),
        async setAccess() {
          order.push("write_repo_json")
          if (failedOperation === "access") throw new Error("access write failed")
        },
        acquireAccessPending: async () => { throw new Error("not used") },
        completePendingAccess: async () => { throw new Error("not used") },
        setErrorHandler: () => {},
      },
      database: {
        async appendUser() { order.push("append_user"); return { row_position: 1n } },
        async appendEvent() { return { row_position: 2n } },
        async page() { return { events: [], has_older: false, has_newer: false } },
        async readMessageBody() { return null },
        async materializeNormalizedHistory() { return { row_position: 1n, message_count: 0 } },
        async readNormalizedHistory() { return null },
        async readProtocolHistory() { return { input: [] } },
        async getSessionCurrent() { return null },
      },
      modelApi: {
        async setActiveModel() {
          order.push("write_settings_toml")
          if (failedOperation === "model") throw new Error("model write failed")
        },
      },
      models: [{ provider: "openai", model_id: "selected", name: "Selected", credential_signature: "key", context_limit: 12000 }],
      activeModelId: "selected",
      accessOptions: [{ id: "read_only", filesystem_access: "read_only", network_access: "none", description: "Read only" }],
      renderBuffer: createChatRenderBuffer(),
      runSession: async () => { order.push("run_session") },
      onError: (error) => errors.push(error),
    })
    orchestrator.inputBuffer.push({ type: "send", id: "send-1", text: "hello",
      items: { model_id: "selected", access: "read_only" } })
    await until(() => errors.length > 0)
    expect(order).toEqual(failedOperation === "model"
      ? ["write_settings_toml"]
      : ["write_settings_toml", "write_repo_json"])
    expect(orchestrator.activityBuffer.value()).toBe("")
  })
}

test("Session request_failed is durably appended, rendered as failed compaction, and forwarded unchanged", async () => {
  const errors: unknown[] = []
  const events: RuntimeEvent[] = []
  let nextRow = 0n
  const append = async (entry: RuntimeEvent) => {
    entry.row_position = ++nextRow
    events.push(entry)
    return { row_position: nextRow }
  }
  const database: DatabaseApi = {
    appendEvent: async (_directory, _file, entry) => append(entry),
    appendUser: async (_directory, _file, entry) => append(entry),
    readMessageBody: async () => ({ messages: [] }),
    materializeNormalizedHistory: async () => ({ row_position: nextRow, message_count: 0 }),
    readNormalizedHistory: async () => ({ messages: [] }),
    readProtocolHistory: async () => ({ input: [] }),
    getSessionCurrent: async () => ({ provider: "openai", model_id: "fixture", messages: [] }),
    page: async (_directory, _file, before, limit = 120, after) => {
      const selected = events.filter((entry) =>
        (before === undefined || entry.row_position! < before)
        && (after === undefined || entry.row_position! > after))
      return { events: selected.slice(-limit), has_older: false, has_newer: false }
    },
  }
  const error = {
    source: "sessions_v2", operation: "request", type: "dependency_error",
    message: "Provider compaction failed", data: [], causes: [{
      source: "provider", operation: "compaction", type: "http_error",
      message: "HTTP status 500", data: [{ status_code: 500 }], causes: [],
    }],
  }
  const now = Date.now()
  const renderBuffer = createChatRenderBuffer()
  const orchestrator = createChatOrchestrator({
    workspace: "D:/repo",
    conversation: {
      currentConversation: () => ({ conversation_id: "fixture", db_path: "fixture", db_file: "conversation.db",
        repository: { path: "D:/repo", access: "read_only", filesystem_access: "read_only", network_access: "none" } }),
      setAccess: async () => {}, acquireAccessPending: async () => {}, completePendingAccess: async () => {},
      setErrorHandler: () => {},
    } as unknown as ConversationApi,
    database,
    modelApi: { setActiveModel: async () => {} },
    models: [{ provider: "openai", model_id: "fixture", name: "Fixture", credential_signature: "key", context_limit: 64000 }],
    activeModelId: "fixture",
    accessOptions: [{ id: "read_only", filesystem_access: "read_only", network_access: "none", description: "read only" }],
    renderBuffer,
    sessionConfig: { build: async () => ({
      model: { url: "https://api.openai.com/v1/responses" },
      protocol: { include_thinking_in_history: true },
    } as PreparedSessionConfig) },
    runSession: async (_config, buffer) => {
      buffer.push({ ...event(1, "provider", "started", { phase: "summary" }, "summary-1"), timestamp_ms: now - 5000 })
      buffer.push({ ...event(2, "provider", "http_error", { phase: "summary", error: error.causes[0] }, "summary-1"),
        timestamp_ms: now - 1500, level: 4 })
      buffer.push({ ...event(2, "sessions_v2", "request_failed", { turn_id: 1, error }), timestamp_ms: now - 1000,
        level: 4, references: [] })
      throw error
    },
    onError: (value) => errors.push(value),
  })
  orchestrator.inputBuffer.push({ type: "send", id: "send-1", text: "hello", items: { model_id: "fixture", access: "read_only" } })
  await until(() => errors.length > 0)
  expect(errors[0]).toBe(error)
  expect(events.map((entry) => entry.type)).toEqual(["user_message", "started", "http_error", "request_failed"])
  expect((events[2]!.data as { error: unknown }).error).toBe(error.causes[0])
  expect((events[3]!.data as { error: unknown }).error).toBe(error)
  expect(renderBuffer.snapshot()).toMatchObject([
    { type: "user" }, { type: "tool", name: "summary", payload: { status: "failed", seconds: 4 } },
  ])
})
