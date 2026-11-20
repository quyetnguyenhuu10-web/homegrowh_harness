import { expect, test } from "bun:test"
import { is_hh_error } from "@hh/error-contract"
import type { ChatInput } from "../../tui/src/index.js"
import type { ModelOption } from "../src/lib/model-api.js"
import type { AccessOption } from "../src/lib/access-api.js"
import type { SessionEvent } from "../src/package/host_chat.public.js"
import { WakeEventBuffer } from "../src/package/wake-event-buffer.js"
import { selectedModel, selectedAccess } from "../src/package/chat-input-selection.js"
import { userEvent } from "../src/package/user-message-event.js"
import {
  isCancelEvent, isCancellation, activityFromEvent, contextUsageFromEvent,
  refreshesTranscript,
} from "../src/package/session-event-classification.js"

function event(source: string, type: string, data: unknown = {}): SessionEvent {
  return { source, type, data, sequence: 1, timestamp_ms: 1, level: 2, references: [] }
}

test("event queue drains ordered events and then resolves its pending reader at close", async () => {
  const buffer = new WakeEventBuffer()
  const first = event("provider", "data")
  const second = event("sessions_v2", "tool_ready")
  const pending = buffer.next()
  buffer.push(first, second)
  expect(await pending).toBe(first)
  buffer.close()
  expect(await buffer.next()).toBe(second)
  expect(await buffer.next()).toBeNull()
  const closed = new WakeEventBuffer()
  const reader = closed.next()
  closed.close()
  expect(await reader).toBeNull()
})

test("model/access leaves select by explicit ID and preserve errors", () => {
  const models: ModelOption[] = [{
    model_id: "model-a", name: "Model A", provider: "openai",
    credential_signature: "sig", context_limit: 4000,
  }]
  const access: AccessOption[] = [{
    id: "read_only", description: "Read only",
    filesystem_access: "read_only", network_access: "none",
  }]
  const input: ChatInput = {
    type: "send", id: "input-1", items: { model_id: "model-a", access: "read_only" }, text: "Hello",
  }
  expect(selectedModel(models, input)).toBe(models[0])
  expect(selectedAccess(access, input)).toBe(access[0])
  expect(() => selectedModel(models, { ...input, items: { ...input.items, model_id: "bad" } })).toThrow()
  expect(() => selectedAccess(access, { ...input, items: { ...input.items, access: "bad" } })).toThrow()
  const a = userEvent(input, models[0]!, "conversation-a")
  const b = userEvent(input, models[0]!, "conversation-a")
  expect(b.sequence > a.sequence).toBe(true)
  expect(a.data).toEqual({ content: "Hello", input_id: "input-1", provider: "openai", model_id: "model-a" })
  expect(a.references).toEqual([{ type: "conversation_id", value: "conversation-a" }])
})

test("event classification follows Session semantics and safe uint64 usage", () => {
  expect(isCancelEvent(event("sessions_v2", "cancel_finished"))).toBe(true)
  expect(isCancelEvent(event("provider", "cancel_finished"))).toBe(false)
  expect(activityFromEvent(event("provider", "data", { phase: "request", response: "reasoning" }))).toBe("Đang suy nghĩ")
  expect(activityFromEvent(event("provider", "data", { phase: "request", response: "content" }))).toBe("Đang trả lời")
  expect(contextUsageFromEvent(event("sessions_v2", "context_usage", { used: 1234n }))).toBe(1234)
  expect(contextUsageFromEvent(event("sessions_v2", "context_usage", { used: BigInt(Number.MAX_SAFE_INTEGER) + 1n }))).toBeNull()
  expect(contextUsageFromEvent(event("session_runtime", "command_finished", {
    command: "declare_request", result: { context_usage: 55 },
  }))).toBe(55)
  expect(refreshesTranscript(event("sessions_v2", "tool_result"), null)).toBe(true)
  expect(refreshesTranscript(event("provider", "data"), null)).toBe(false)
  const root = { source: "sessions_v2", operation: "request", type: "cancelled",
    message: "cancelled", data: [], causes: [] }
  expect(isCancellation({ ...root, type: "dependency_error", causes: [root] }, is_hh_error)).toBe(true)
})
