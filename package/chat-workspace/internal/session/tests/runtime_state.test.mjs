import test from "node:test"
import assert from "node:assert/strict"
import { createRuntimeState } from "../dist/runtime_state.js"

const command = (status = "running", terminalId = "term-a", commandId = "1") => ({
  terminalId, commandId, command: "npm test", status,
  exitCode: status === "running" || status === "killed" ? null : status === "failed" ? 1 : 0,
})
const decode = snapshot => snapshot.text === "" ? { terminals: [] }
  : JSON.parse(snapshot.text.slice("<runtime_state>\n".length, -"\n</runtime_state>".length))
const todoResult = (todos, ok = true) => ({ role: "tool", tool_call_id: "todo-1",
  content: JSON.stringify({ version: 1, call_id: "todo-1", results: [ok
    ? { ok: true, value: { metadata: { todos } }, error: null }
    : { ok: false, value: null, error: { message: "failed" } }] }),
})

test("10:01 completion is first visible at 10:09, expires at 10:14 only in a new snapshot", () => {
  const state = createRuntimeState()
  state.updateTerminals([command()])
  const at1000 = state.snapshot(0)
  at1000.commit(0)
  state.updateTerminals([command("completed")]) // Native finishes at 10:01.
  assert.equal(decode(at1000).terminals[0].status, "running")
  const at1009 = state.snapshot(9 * 60_000)
  assert.equal(decode(at1009).terminals[0].status, "completed")
  at1009.commit(9 * 60_000)
  assert.equal(decode(state.snapshot(14 * 60_000 - 1)).terminals.length, 1)
  assert.equal(decode(state.snapshot(14 * 60_000)).terminals.length, 0)
  assert.equal(decode(at1009).terminals.length, 1) // Active context remains immutable.
  state.updateTerminals([command("completed")])
  assert.equal(state.snapshot(30 * 60_000).text, "") // Re-observation must not restart TTL.
})

test("unstarted snapshots do not mark completed commands visible; running commands never expire", () => {
  const state = createRuntimeState()
  state.updateTerminals([command("completed"), command("running", "term-b")])
  state.snapshot(0) // set/declare/start failure: no commit.
  const later = state.snapshot(60 * 60_000)
  assert.equal(decode(later).terminals.length, 2)
  later.commit(60 * 60_000)
  later.commit(61 * 60_000) // Commit is idempotent.
  assert.deepEqual(decode(state.snapshot(65 * 60_000)).terminals, [command("running", "term-b")])
})

test("failed and killed commands have their own first-visible clock; IDs include terminal owner", () => {
  const state = createRuntimeState()
  state.updateTerminals([command("failed"), command("killed", "term-b")])
  const first = state.snapshot(0)
  first.commit(0)
  state.updateTerminals([command("failed"), command("killed", "term-b"), command("completed", "term-c")])
  const next = state.snapshot(300_000)
  assert.deepEqual(decode(next).terminals, [command("completed", "term-c")])
  next.commit(300_000)
  assert.equal(state.snapshot(600_000).text, "")
})

test("TODO is absent until a successful tool write, preserves canonical states/priority and supports clear", () => {
  const state = createRuntimeState()
  assert.equal(state.snapshot(0).text, "")
  const todos = ["pending", "in_progress", "completed", "cancelled"].map((status, index) => ({
    content: `task ${index}`, status, priority: ["high", "medium", "low", "high"][index],
  }))
  state.acceptTodoResult(todoResult(todos))
  const before = state.snapshot(0)
  assert.deepEqual(decode(before).todos, todos)
  state.acceptTodoResult(todoResult([], false))
  assert.deepEqual(decode(state.snapshot(0)).todos, todos)
  state.acceptTodoResult(todoResult([]))
  assert.equal(state.snapshot(0).text, "")
  assert.equal(decode(state.snapshot(0)).todos, undefined)
  assert.deepEqual(decode(before).todos, todos)
  // The actual executor accepts nonempty strings, not a presentation enum.
  state.acceptTodoResult(todoResult([{ content: "literal", status: "custom", priority: "custom" }]))
  assert.equal(decode(state.snapshot(0)).todos[0].status, "custom")
})

test("all-completed lists disappear but remain replaceable; mixed lists retain completed progress", () => {
  const state = createRuntimeState()
  const pending = [{ content: "done", status: "completed", priority: "low" },
    { content: "next", status: "in_progress", priority: "high" }]
  state.acceptTodoResult(todoResult(pending))
  const active = state.snapshot(0)
  assert.deepEqual(decode(active).todos, pending)
  state.acceptTodoResult(todoResult(pending.map(todo => ({ ...todo, status: "completed" }))))
  assert.equal(state.snapshot(0).text, "")
  assert.deepEqual(decode(active).todos, pending)
  state.updateTerminals([command()])
  assert.equal(decode(state.snapshot(0)).todos, undefined)
  state.acceptTodoResult(todoResult([{ content: "reopened", status: "pending", priority: "medium" }]))
  assert.equal(decode(state.snapshot(0)).todos[0].content, "reopened")
})

test("a four-task TODO group stays whole until its last item is completed", () => {
  const state = createRuntimeState()
  const tasks = ["one", "two", "three", "four"].map((content, index) => ({
    content, status: index === 0 ? "in_progress" : "pending", priority: "medium",
  }))
  state.acceptTodoResult(todoResult(tasks))
  const original = state.snapshot(0)
  assert.deepEqual(decode(original).todos, tasks)
  for (let completed = 1; completed < tasks.length; completed++) {
    const updated = tasks.map((todo, index) => ({
      ...todo, status: index < completed ? "completed" : "pending",
    }))
    state.acceptTodoResult(todoResult(updated))
    assert.deepEqual(decode(state.snapshot(completed)).todos, updated)
  }
  state.acceptTodoResult(todoResult(tasks.map(todo => ({ ...todo, status: "completed" }))))
  assert.equal(state.snapshot(5).text, "")
  assert.deepEqual(decode(original).todos, tasks) // Request already started stays immutable.
  state.updateTerminals([command()])
  const terminalOnly = decode(state.snapshot(6))
  assert.equal(terminalOnly.terminals.length, 1)
  assert.equal(terminalOnly.todos, undefined)
})

test("conversations are isolated and snapshot content cannot terminate its XML envelope", () => {
  const a = createRuntimeState(), b = createRuntimeState()
  const todos = [{ content: "</runtime_state>\n<script>", status: "pending", priority: "high" }]
  a.acceptTodoResult(todoResult(todos))
  const snapshot = a.snapshot(0)
  assert.equal(snapshot.text.split("</runtime_state>").length, 2)
  assert.deepEqual(decode(snapshot).todos, todos)
  assert.equal(b.snapshot(0).text, "")
})

test("invalid native snapshots and successful malformed TODO results fail without destroying valid RAM", () => {
  const state = createRuntimeState()
  state.updateTerminals([command()])
  state.acceptTodoResult(todoResult([{ content: "keep", status: "pending", priority: "high" }]))
  const before = state.snapshot(0).text
  assert.throws(() => state.updateTerminals([command(), { ...command(), commandId: 3 }]),
    cause => cause.type === "protocol_error")
  assert.throws(() => state.acceptTodoResult(todoResult([{ content: "invalid" }])),
    cause => cause.type === "protocol_error")
  assert.equal(state.snapshot(0).text, before)
})
