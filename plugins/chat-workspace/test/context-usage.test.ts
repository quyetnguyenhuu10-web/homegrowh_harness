import { expect, test } from "bun:test"
import { contextUsageFromEvent } from "../../../package/chat-workspace/src/backend/context_usage.js"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import type { SessionEvent } from "../../../package/chat-workspace/internal/session/dist/session.public.js"

const event = (source: string, type: string, data: unknown): SessionEvent => ({
  kind: "event", source, type, data, sequence: 1, level: 2, timestamp_ms: 10, references: [],
})

test("Desktop preserves every Session usage value and both native event shapes", () => {
  expect(contextUsageFromEvent(event("sessions_v2", "context_usage",
    { used: 101, limit: 8000 }))).toEqual({ used: 101, limit: 8000 })
  expect(contextUsageFromEvent(event("session_runtime", "command_finished",
    { command: "declare_request", result: { context_usage: 123n, context_limit: "8000" } })))
    .toEqual({ used: 123, limit: 8000 })
  expect(contextUsageFromEvent(event("session_runtime", "command_finished",
    { command: "request_status", result: { context_usage: 200, context_limit: 8000 } }))).toBeNull()
  expect(contextUsageFromEvent(event("provider", "data", { used: 600, limit: 8000 }))).toBeNull()
  expect(() => contextUsageFromEvent(event("sessions_v2", "context_usage", { used: -1, limit: 8000 })))
    .toThrow("nonnegative safe integers")
  expect(() => contextUsageFromEvent(event("sessions_v2", "context_usage", { used: 0, limit: "9007199254740992" })))
    .toThrow("nonnegative safe integers")
})

test("UI owns one observable context display per selected conversation; background usage never leaks", () => {
  const ui = createDesktopUiState()
  const observed: Array<{ used: number | null; limit: number }> = []
  ui.contextUsage.subscribe(value => observed.push(value))
  ui.setDefaultContextLimit(8000)
  ui.open("conversation-a", "view-1")
  expect(ui.contextUsage.value()).toEqual({ used: null, limit: 8000 })
  ui.receive({ type: "context_usage", conversationId: "conversation-a", usage: { used: 100, limit: 8000 } })
  ui.receive({ type: "context_usage", conversationId: "conversation-a", usage: { used: 200, limit: 8000 } })
  expect(observed.slice(-2)).toEqual([{ used: 100, limit: 8000 }, { used: 200, limit: 8000 }])
  ui.open("conversation-b", "view-2")
  expect(ui.contextUsage.value()).toEqual({ used: null, limit: 8000 })
  ui.receive({ type: "context_usage", conversationId: "conversation-a", usage: { used: 450, limit: 8000 } })
  expect(ui.contextUsage.value()).toEqual({ used: null, limit: 8000 })
  ui.receive({ type: "context_usage", conversationId: "conversation-b", usage: { used: 5, limit: 16000 } })
  expect(ui.contextUsage.value()).toEqual({ used: 5, limit: 16000 })
  ui.open("conversation-a", "view-3")
  expect(ui.contextUsage.value()).toEqual({ used: 450, limit: 8000 })
  expect(() => ui.receive({ type: "context_usage", conversationId: "conversation-a",
    usage: { used: 300, limit: 0 } })).toThrow()
})
