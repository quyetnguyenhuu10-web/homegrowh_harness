import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createToolStatusParser } from "../dist/tool_status.public.js"

// Use the distributable rules, so stale/missing build artifacts cannot pass.
const parser = createToolStatusParser(JSON.parse(readFileSync(new URL("../dist/tool_status.json", import.meta.url), "utf8")))
const error = { source: "chat_workspace", operation: "SendMessage", type: "state_error",
  message: "Repo mismatch", data: [], causes: [] }
const receipt = { accepted: true, inputId: "input", conversationId: "a", delivery: "send" }

for (const batch of [false, true]) {
  for (const [name, args, value] of [
    ["SendMessage", { conversationId: "a", text: "Task" }, receipt],
    ["ListConversations", {}, { currentConversationId: "a", conversations: [{ id: "a", title: "Agent A", status: "active" },
      { id: "b", title: "Agent B", status: "idle" }] }],
  ]) test(`${name} ${batch ? "Execute child" : "direct"} snapshot/result yields an ordinary UI row`, () => {
    const id = batch ? "execute/child/0" : "direct-call"
    const identity = batch ? { batch_parent_call_id: "execute", batch_child_id: "0" } : {}
    const snapshot = parser.parse({ source: "sessions_v2", type: batch ? "tool_batch_snapshot" : "tool_snapshot",
      data: { ...identity, turn_id: 1, tool_index: 0, ready: true,
        tool_call: { id, function: { name, arguments: JSON.stringify(args) } } } })
    assert.equal(snapshot.name, name)
    const pending = parser.project(name, snapshot.arguments)
    assert.equal(pending.renderer, name)
    assert.equal(pending.lifecycle, "ordinary")
    const completed = parser.parse({ source: "sessions_v2", type: batch ? "tool_batch_result" : "tool_result",
      data: { ...identity, call_id: id, result: { tool_call_id: id,
        content: JSON.stringify({ results: [{ ok: true, value, error: null }] }) } } })
    assert.equal(completed.callId, id)
    const rendered = parser.project(name, snapshot.arguments, completed.result)
    assert.equal(rendered.payload.success, true)
    if (name === "SendMessage") {
      assert.equal(rendered.payload.text, "Task")
      assert.equal(rendered.payload.delivery, "send")
    } else {
      assert.equal(rendered.payload.currentConversationId, "a")
      assert.deepEqual(rendered.payload.conversations, value.conversations)
    }
  })
}

test("SendMessage per-target errors survive result decoding instead of becoming an empty success", () => {
  const deliveries = [{ conversationId: "a", value: receipt, error: null },
    { conversationId: "b", value: null, error }]
  const result = parser.normalize(JSON.stringify({ results: [{ ok: true, value: { deliveries }, error: null }] }))
  const view = parser.project("SendMessage", { conversationIds: ["a", "b"], text: "Task" }, result)
  assert.deepEqual(view.payload.deliveries, deliveries)
})

test("SendMessage single-target error remains failure", () => {
  const result = parser.normalize(JSON.stringify({ results: [{ ok: false, value: null, error }] }))
  const view = parser.project("SendMessage", { conversationId: "b", text: "Task" }, result)
  assert.equal(view.payload.success, false)
  assert.match(view.payload.failureMessage, /Repo mismatch/)
})
