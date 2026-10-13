import { expect, test } from "bun:test"
import { projectThinkingCurrent, projectThinkingHistory } from "../../../plugins/session-api-v2/src/history_policy.js"

test("disabled thinking replay removes reasoning but retains content, tools and order", () => {
  const history: unknown[] = [
    { role: "user", content: "question" },
    { role: "assistant", reasoning: "trace", reasoning_content: "trace" },
    { role: "assistant", content: "answer", reasoning_content: "private", tool_calls: [
      { id: "c1", function: { name: "read", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
    { role: "assistant", content: "follow-up", reasoning_details: [{ type: "text", text: "x" }] },
  ]
  const current = { provider: "openai", messages: [
    { role: "assistant", reasoning_content: "current" },
    { role: "user", content: "continue" },
  ] }
  const projected = projectThinkingHistory(history, false)
  expect(projected).toEqual([
    history[0],
    { role: "assistant", content: "answer", tool_calls: (history[2] as Record<string, unknown>).tool_calls },
    history[3],
    { role: "assistant", content: "follow-up" },
  ])
  expect(projectThinkingCurrent(current, false)).toEqual({
    provider: "openai", messages: [current.messages[1]],
  })
  expect((history[1] as Record<string, unknown>).reasoning_content).toBe("trace")
  expect(current.messages[0].reasoning_content).toBe("current")
  expect(projectThinkingHistory(history, true)).toBe(history)
  expect(projectThinkingCurrent(current, true)).toBe(current)
})

test("enabled thinking replay treats thinking as optional: no field, no synthesis, no error", () => {
  const history: unknown[] = [
    { role: "user", content: "question" },
    { role: "assistant", content: "answer" },
    { role: "assistant", tool_calls: [{ id: "call", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call", content: "result" },
  ]
  const current = { model_id: "fixture", messages: [{ role: "user", content: "continue" }] }
  expect(projectThinkingHistory(history, true)).toBe(history)
  expect(projectThinkingCurrent(current, true)).toBe(current)
  expect(projectThinkingHistory(history, false)).toEqual(history)
  expect(projectThinkingCurrent(current, false)).toEqual(current)
  expect(JSON.stringify(projectThinkingHistory(history, true))).not.toContain("reasoning")
})
