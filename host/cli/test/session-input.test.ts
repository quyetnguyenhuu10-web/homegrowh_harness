import { expect, test } from "bun:test"
import { createSendApi } from "../src/send-api.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import type { DatabaseApi } from "../src/lib/database-api.js"
import type { ModelApi } from "../src/lib/model-api.js"
import type { PreparedSessionConfig, SessionConfigApi } from "../src/lib/session-config-api.js"
import type { RuntimeEvent } from "../src/runtime.js"
import { EventBus } from "../src/event-bus.js"

const current = { provider: "openai", model_id: "fixture-model", messages: [{ role: "user", content: "new question" }] }

const cases: Array<{ name: string; history: Array<Record<string, unknown>> }> = [
  { name: "failed previous request", history: [{ role: "user", content: "previous request that failed" }] },
  { name: "reasoning-only history", history: [{ role: "user", content: "previous question" },
    { role: "assistant", reasoning: "thinking", reasoning_content: "thinking" }] },
]

for (const { name, history } of cases) test(`send preserves the database message envelope (${name})`, async () => {
  let builtHistory: unknown[] | undefined
  let builtCurrent: Record<string, unknown> | undefined
  const order: string[] = []
  let persistedUser: RuntimeEvent | undefined
  const repository = { path: "fixture-workspace", access: "pending" as const,
    filesystem_access: "read_write" as const, network_access: "none" as const }
  const conversation = {
    currentConversation: () => ({ conversation_id: "conversation", db_path: "fixture", db_file: "fixture.db", repository }),
    acquireAccessPending: async () => ({ repository, selected_access: "approval_required" as const, token: "lease" }),
    completePendingAccess: async (_token: string) => repository,
    setAccess: async () => {}, setErrorHandler: () => {},
  } satisfies ConversationApi
  const database = {
    appendEvent: async () => {}, page: async () => ({ events: [], has_older: false, has_newer: false }),
    appendUser: async (_directory, _file, event) => {
      order.push("append_user")
      persistedUser = event
      event.row_position = 1n
      return { row_position: 1n }
    },
    history: async () => { order.push("history"); return { messages: history }; },
    sessionCurrent: async () => { order.push("session_current"); return current; },
  } satisfies DatabaseApi
  const model = {
    activeModel: async () => ({ provider: "openai", model_id: "fixture-model", name: "Fixture", credential_signature: "fixture-key" }),
    listModels: async () => [{ provider: "openai", model_id: "fixture-model", name: "Fixture", credential_signature: "fixture-key" }],
    setActiveModel: async () => {}, setErrorHandler: () => {},
  } satisfies ModelApi
  const prepared: PreparedSessionConfig = {
    credential_signature: "fixture-key", history, session_current: current, tool_definitions: [], provider: "openai",
    endpoint: "https://example.invalid", model_id: "fixture-model", context_limit: 1000, compact_threshold: 800,
    tool_result_timeout_ms: 1000, session_timeout_ms: 1000, compaction_prompt: "compact",
    workspace_path: repository.path, settings_path: "fixture-settings", filesystem_access: "read_write",
    network_access: "none", workspace_registry_mode: "refresh",
  }
  const sessionConfig = { build: async (_workspace, _modelId, nextHistory, nextCurrent) => {
    order.push("build_config")
    builtHistory = nextHistory; builtCurrent = nextCurrent; return prepared
  } } satisfies SessionConfigApi
  let rendered: RuntimeEvent | undefined
  const bus = new EventBus()
  bus.subscribe(async event => {
    const data = event.data as any
    if (event.type === "user_message") {
      order.push("render_user")
      rendered = event
      await database.appendUser("fixture", "fixture.db", event)
      return
    }
    if (event.type === "workspace_access_pending") {
      event.result = await conversation.acquireAccessPending()
      return
    }
    if (event.type === "workspace_access_restore" && typeof data?.token === "string") {
      event.result = await conversation.completePendingAccess(data.token)
    }
  })
  const result = await createSendApi(conversation, database, model, sessionConfig, bus).send("new question")
  expect(rendered).toBe(persistedUser)
  expect(rendered).toMatchObject({
    source: "host_cli", type: "user_message", row_position: 1n,
    data: { content: "new question", provider: "openai", model_id: "fixture-model" },
  })
  expect(order.indexOf("render_user")).toBeLessThan(order.indexOf("append_user"))
  expect(order.indexOf("render_user")).toBeLessThan(order.indexOf("history"))
  expect(order.indexOf("render_user")).toBeLessThan(order.indexOf("session_current"))
  expect(order.indexOf("render_user")).toBeLessThan(order.indexOf("build_config"))
  expect(builtHistory).toBe(history)
  expect(builtCurrent).toBe(current)
  expect(result.config.history).toBe(history)
  expect(result.config.session_current).toBe(current)
  expect([...result.history.messages, ...result.session_current.messages]).toEqual([
    ...history, { role: "user", content: "new question" },
  ])
})
