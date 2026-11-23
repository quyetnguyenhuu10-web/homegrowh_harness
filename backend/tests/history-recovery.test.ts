import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { normalizeRuntimeEvent, projectHistoryFromCanonicalEvents } from "../../lib/conversation-store/dist/index.js"
import { is_hh_error } from "@hh/error-contract"
import { recoverInterruptedRequestHistory } from "../src/backend/history_recovery.js"
import type { SessionEvent } from "../../package/chat-workspace/internal/session/dist/session.public.js"

const protocol = resolve(import.meta.dir, "../../configs/model_protocol.json")
let sequence = 0
const entry = (sendId: string, source: string, type: string, data: Record<string, unknown>): SessionEvent => ({
  kind: "event", sequence: ++sequence, timestamp_ms: 1793362917472 + sequence,
  source, level: 2, type, references: [{ type: "desktop_run_id", value: sendId }], data,
})
const call = (id: string) => ({ id, type: "function", function: { name: "Execute", arguments: '{"calls":[]}' } })
const base = (id: string, complete = false) => [
  entry(id, "host_desktop", "user_message", { input_id: id, content: "Yêu cầu trước" }),
  entry(id, "sessions_v2", "request_start", { turn_id: 1 }),
  entry(id, "sessions_v2", "tool_snapshot", { turn_id: 1, tool_index: 0, ready: true, tool_call: call("pending-call") }),
  ...(complete ? [entry(id, "sessions_v2", "session_finished", { turn_id: 1 })] : []),
]
const project = (events: SessionEvent[]) =>
  recoverInterruptedRequestHistory(events, events.map(event => normalizeRuntimeEvent(event, protocol)), protocol, {
    project: projectHistoryFromCanonicalEvents, isError: is_hh_error,
  })

test("an interrupted last Request is excluded from model context, not the original event log", () => {
  sequence = 0
  const events = base("interrupted-send")
  const previousCount = events.length
  const recovery = project(events)
  expect(events).toHaveLength(previousCount)
  expect(recovery.interruptedCallIds).toEqual(["pending-call"])
  expect(recovery.interruptedSendIds).toEqual(["interrupted-send"])
  expect(recovery.messages.some(message => message.role === "user")).toBe(true)
  expect(recovery.messages.some(message => message.role === "assistant"
    && Array.isArray(message.tool_calls) && message.tool_calls.length > 0)).toBe(false)
})

test("a completed Send with missing tool output still fails closed", () => {
  sequence = 0
  const events = base("completed-send", true)
  expect(() => project(events)).toThrow()
})

test("recovery still works when newer Sends follow the same interrupted history", () => {
  sequence = 0
  const events = base("interrupted-send")
  const later = "subsequent-send"
  events.push(entry(later, "host_desktop", "user_message", { input_id: later, content: "Yêu cầu mới" }))
  events.push(entry(later, "sessions_v2", "session_finished", { turn_id: 2 }))
  const recovery = project(events)
  expect(recovery.interruptedSendIds).toEqual(["interrupted-send"])
  expect(recovery.messages.some(message => message.role === "user" && message.content === "Yêu cầu mới")).toBe(true)
})

test("unfinished calls from an earlier Request are never silently discarded", () => {
  sequence = 0
  const events = base("incomplete-middle")
  events.push(entry("incomplete-middle", "sessions_v2", "request_start", { turn_id: 2 }))
  expect(() => project(events)).toThrow()
})

test("healthy histories are unchanged", () => {
  sequence = 0
  const events = [entry("healthy", "host_desktop", "user_message",
    { input_id: "healthy", content: "Xin chào" }),
  entry("healthy", "sessions_v2", "session_finished", { turn_id: 1 })]
  const fragments = events.map(event => normalizeRuntimeEvent(event, protocol))
  expect(project(events).messages).toEqual(projectHistoryFromCanonicalEvents(events, fragments, protocol).messages)
  expect(project(events).interruptedCallIds).toEqual([])
})

test("provider failure after native model_response_started keeps the exact user turn in model history", () => {
  sequence = 0
  const events = [
    entry("started", "host_desktop", "user_message", {
      input_id: "started", content: "Prefix must not change", model_id: "m", provider: "openai",
    }),
    entry("started", "sessions_v2", "request_start", { turn_id: 1 }),
    entry("started", "sessions_v2", "model_response_started",
      { turn_id: 1, proof: "token_or_tool_call" }),
    entry("started", "sessions_v2", "request_failed", { turn_id: 1,
      error: { source: "model_protocol", type: "provider_error", operation: "request",
        message: "Upstream failure", data: [], causes: [] } }),
  ]
  const full = events.map(event => normalizeRuntimeEvent(event, protocol))
  expect(project(events).messages)
    .toEqual(projectHistoryFromCanonicalEvents(events, full, protocol).messages)
  expect(project(events).messages)
    .toContainEqual({ role: "user", content: "Prefix must not change" })
})

test("only explicitly pre-request failures are omitted from model history", () => {
  sequence = 0
  const events = [
    entry("preflight", "host_desktop", "user_message", {
      input_id: "preflight", content: "Never reached the model", model_id: "m",
      provider: "openai", user_message_failed: true, user_message_failure_stage: "before_request",
    }),
    entry("old-flag", "host_desktop", "user_message", {
      input_id: "old-flag", content: "Old flag is ambiguous", model_id: "m",
      provider: "openai", user_message_failed: true,
    }),
    entry("old-flag", "sessions_v2", "request_start", { turn_id: 1 }),
  ]
  const messages = project(events).messages
  expect(messages.some(message => message.role === "user"
    && message.content === "Never reached the model")).toBe(false)
  expect(messages).toContainEqual({ role: "user", content: "Old flag is ambiguous" })
})
