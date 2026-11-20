import { expect, test } from "bun:test"
import { previousContextCheckpoint } from "../../../backend/src/backend/previous_context.js"
import { reusablePreviousContext } from "../../../package/chat-workspace/internal/session/src/session.previous_context.js"
import { ownedSessionEvent } from "../../../backend/src/backend/session_event_owner.js"
import type { SessionEvent } from "../../../package/chat-workspace/internal/session/src/session.types.js"

const owner = "send-a"
const event = (source: string, type: string, data: unknown, send = owner): SessionEvent => ({
  kind: "event", source, type, data, sequence: 1, timestamp_ms: 1, level: 2,
  references: [{ type: "desktop_run_id", value: send }],
})
const fixed = {
  model: { id: "model-a", url: "https://api.example/v1/responses", reasoning_effort: "high" },
  protocol: { registry_path: "protocol.json" },
  tools: { definitions: [{ name: "Execute" }], groups: {}, result_timeout_ms: 100 },
  context: { limit_tokens: 872000, compact_threshold_tokens: 697600 },
}
const user = { role: "user", content: "before" }
const assistant = { role: "assistant", response_item: { type: "message", content: "done" } }
const fingerprint = "a".repeat(64)
const priorConfig = { ...fixed, conversation: { history: [], current: { messages: [user] },
  context_prompt: "fixed instructions", compaction_prompt: "summary" } }
const closeHistory = [user]
const completed = [
  event("chat_workspace", "session_config", { config: priorConfig }),
  event("sessions_v2", "context_usage", {
    checkpoint_exact: true, checkpoint: 477400, used: 477400, tools_completed: 0, turn_id: 6 }),
  event("sessions_v2", "session_finished", { turn_id: 6 }),
  event("session_runtime", "command_finished", {
    command: "close", result: { history: closeHistory, usage: { context: 477400 },
      history_message_count: 1, history_fingerprint: fingerprint } }),
]

test("reuses exact last provider usage rather than estimating prior history or fixed context", () => {
  const checkpoint = previousContextCheckpoint(completed)
  expect(checkpoint?.used).toBe(477400)
  const next = { ...fixed, conversation: { context_prompt: "fixed instructions",
    history: [user, assistant], current: { messages: [{ role: "user", content: "new" }] } } }
  expect(reusablePreviousContext(checkpoint, next)).toEqual({
    used: 477400, historyMessageCount: 1, historyFingerprint: fingerprint,
  })
  // Repeated reuse must not compare the previous derived checkpoint as fixed context.
  const previousWithHint = { ...checkpoint!, config: { ...checkpoint!.config,
    context: { ...fixed.context, previous_request_context_usage: 300000 } } }
  expect(reusablePreviousContext(previousWithHint, next)).toEqual({
    used: 477400, historyMessageCount: 1, historyFingerprint: fingerprint,
  })
})

test("rejects missing native proof, incomplete close and newer unconfirmed Sends", () => {
  expect(previousContextCheckpoint(completed.slice(0, 3))).toBeUndefined()
  expect(previousContextCheckpoint(completed.filter(item => item.type !== "session_finished"))).toBeUndefined()
  expect(previousContextCheckpoint([...completed,
    event("host_desktop", "user_message", { content: "not confirmed" }, "send-b")])).toBeUndefined()
  expect(previousContextCheckpoint(completed.map(item => item.type !== "context_usage"
    ? item : event("sessions_v2", "context_usage", {
        checkpoint_exact: false, checkpoint: 696731, used: 704455, tools_completed: 1, turn_id: 6 }))))
    .toBeUndefined()
  expect(previousContextCheckpoint(completed.map(item => item.type !== "command_finished"
    ? item : event("session_runtime", "command_finished", {
        command: "close", result: { history: closeHistory, usage: { context: 99999 },
          history_message_count: 1, history_fingerprint: fingerprint } }))))
    .toBeUndefined()
  expect(previousContextCheckpoint(completed.map(item => item.type !== "command_finished"
    ? item : event("session_runtime", "command_finished", {
        command: "close", result: { history: closeHistory, usage: { context: 477400 } } }))))
    .toBeUndefined()
})

test("rejects changed model, fixed prompt, tool schemas and modified history", () => {
  const checkpoint = previousContextCheckpoint(completed)
  const next = { ...fixed, conversation: { context_prompt: "fixed instructions",
    history: [user, assistant], current: { messages: [] } } }
  expect(reusablePreviousContext(checkpoint, { ...next, model: { ...fixed.model, id: "model-b" } }))
    .toBeUndefined()
  expect(reusablePreviousContext(checkpoint, { ...next, tools: {
    ...fixed.tools, definitions: [{ name: "Other" }] } })).toBeUndefined()
  expect(reusablePreviousContext(checkpoint, { ...next, conversation: {
    ...next.conversation, context_prompt: "changed" } })).toBeUndefined()
  // TS must NOT reject the candidate by deep-comparing modelText and raw JSON.
  // Native performs the actual projected-prefix fingerprint check.
  expect(reusablePreviousContext(checkpoint, { ...next, conversation: {
    ...next.conversation, history: [{ role: "user", content: "edited" }, assistant] } }))
    .toBeDefined()
  expect(reusablePreviousContext(checkpoint, { ...next, conversation: {
    ...next.conversation, history: [user, { role: "tool", content: "extra" }] } }))
    .toBeUndefined()
  expect(reusablePreviousContext(checkpoint, { ...next, conversation: {
    ...next.conversation, history: [user] } })).toBeUndefined()
})

test("raw tool JSON and model-facing modelText are different representations, not a prefix mismatch in TS", () => {
  const priorModelFacing = [{ role: "tool", tool_call_id: "id", content: "concise output" }]
  const rawNext = [{ role: "tool", tool_call_id: "id",
    content: JSON.stringify({ modelText: "concise output", fullData: "large debug content" }) },
    assistant]
  const checkpoint = { ...previousContextCheckpoint(completed)!, historyMessageCount: 1,
    historyFingerprint: fingerprint }
  expect(priorModelFacing[0]?.content).not.toBe(rawNext[0]?.content)
  expect(reusablePreviousContext(checkpoint, { ...fixed,
    conversation: { context_prompt: "fixed instructions", history: rawNext } }))
    .toBeDefined()
})

test("consecutive warm Sends stamp identical owners into RAM and delivery events", () => {
  const nativeEvents = [
    event("host_desktop", "user_message", { content: "before" }),
    event("sessions_v2", "context_usage", {
      checkpoint_exact: true, checkpoint: 477400, used: 477400, tools_completed: 0, turn_id: 6 }),
    event("sessions_v2", "session_finished", { turn_id: 6 }),
    event("session_runtime", "command_finished", {
      command: "close", result: { history: closeHistory, usage: { context: 477400 },
        history_message_count: 1, history_fingerprint: fingerprint } }),
  ].map(item => ({ ...item, references: [] }))
  const original = completed[0]!
  // The native stream is missing desktop_run_id; the Host-owned config has it.
  expect(previousContextCheckpoint([original, ...nativeEvents])).toBeUndefined()

  const liveEvents = [original, ...nativeEvents.map(item => ownedSessionEvent(item, owner))]
  const checkpoint = previousContextCheckpoint(liveEvents)
  expect(checkpoint?.used).toBe(477400)
  expect(reusablePreviousContext(checkpoint, { ...fixed, conversation: {
    context_prompt: "fixed instructions", history: [user, assistant],
  } })).toEqual({ used: 477400, historyMessageCount: 1,
    historyFingerprint: fingerprint })
  expect(liveEvents.every(item => item.references.filter(ref => ref.type === "desktop_run_id")
    .length === 1)).toBe(true)
  expect(ownedSessionEvent(liveEvents[1]!, owner).references).toEqual(liveEvents[1]!.references)
  // A stale/foreign run identity cannot leak into a new Send's event stream.
  expect(ownedSessionEvent(event("sessions_v2", "context_usage", {}, "other"), owner)
    .references.find(ref => ref.type === "desktop_run_id")?.value).toBe(owner)
})
