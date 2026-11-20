import { test } from "node:test"
import assert from "node:assert/strict"
import { createChatClientState } from "../dist/index.js"
import { renderBuffer, reply, render, snapshot } from "./fixtures.mjs"

function state() {
  return createChatClientState({ createRenderBuffer: renderBuffer,
    navigation: { open() {} }, activity: { observe() {}, forget() {} },
    contextUsage: { set() {} }, maxRenderRows: 20,
    isRow: value => value !== null && typeof value === "object" && typeof value.type === "string",
  })
}
const terminal = (status = "completed", owner = "a", sendId = "send") => ({
  type: "activity", activity: { conversationId: owner, sendId, status },
})
const active = (id = "answer", sendId = "send") => ({ ...reply(id, "unchanged content"),
  activeSessionId: sendId, sendId,
})

test("one real terminal receipt clears only matching Session markers, without row replay or content/lifecycle changes", () => {
  const ui = state(), view = ui.open("a", "v")
  const tool = { type: "tool", id: "tool", name: "read", activeSessionId: "send", sendId: "send",
    payload: { status: "completed", output: "original" }, lifecycle: { status: "completed", startedAtMs: 1, finishedAtMs: 2 } }
  const untouched = reply("history")
  ui.receive(render([untouched, active(), tool, active("other-send", "next")]))
  const before = view.buffer.snapshot()
  ui.receive(terminal("completed", "b"))
  assert.deepEqual(view.buffer.snapshot(), before)
  ui.receive(terminal())
  const after = view.buffer.snapshot()
  assert.deepEqual(after.map(row => row.id), before.map(row => row.id))
  assert.equal(after[0], before[0])
  assert.equal(after[3], before[3])
  assert.equal(after[1].activeSessionId, undefined)
  assert.equal(after[1].content, before[1].content)
  assert.equal(after[1].sendId, "send")
  assert.equal(after[2].payload, tool.payload)
  assert.equal(after[2].lifecycle, tool.lifecycle)
  assert.equal(after[2].activeSessionId, undefined)
  ui.receive(terminal())
  assert.equal(view.buffer.snapshot()[1], after[1])
})

test("late append/prepend/update/batch and stale resync cannot revive settled markers, including after navigation", () => {
  const ui = state(); ui.open("b", "other")
  ui.receive(terminal("failed"))
  const view = ui.open("a", "v")
  ui.receive(render([active()]))
  ui.receive({ ...render([]), change: { type: "prepend", items: [active("earlier")] } })
  ui.receive({ ...render([]), change: { type: "update", id: "answer", item: active() } })
  ui.receive({ ...render([]), change: { type: "batch", mutations: [
    { type: "update", id: "earlier", item: active("earlier") },
    { type: "append", items: [active("later")] },
  ] } })
  assert.equal(view.buffer.snapshot().length, 3)
  assert.ok(view.buffer.snapshot().every(row => row.activeSessionId === undefined))
  ui.resync(snapshot([active(), active("later")], { activities: [terminal().activity] }))
  assert.ok(view.buffer.snapshot().every(row => row.activeSessionId === undefined))
  ui.receive({ ...render([]), change: { type: "batch", mutations: [
    { type: "clear" }, { type: "append", items: [active()] },
  ] } })
  assert.equal(view.buffer.snapshot()[0].activeSessionId, undefined)
  ui.forget("a"); ui.open("a", "v")
  ui.receive(render([active()]))
  assert.equal(view.buffer.snapshot()[0].activeSessionId, "send")
})

test("terminal resync clears markers on historical pages without replacing the page or fabricating tool completion", () => {
  const ui = state(), view = ui.open("a", "v")
  ui.receive(render([active(), { type: "tool", id: "resident-terminal", name: "TerminalRun",
    activeSessionId: "send", payload: { status: "running" }, lifecycle: { status: "running", startedAtMs: 1 } }]))
  ui.resync(snapshot([], { atTail: false, activities: [terminal().activity] }))
  const after = view.buffer.snapshot()
  assert.deepEqual(after.map(row => row.id), ["answer", "resident-terminal"])
  assert.ok(after.every(row => row.activeSessionId === undefined))
  assert.equal(after[1].payload.status, "running")
  assert.equal(after[1].lifecycle.status, "running")
})

test("terminal metadata does not claim an unconfirmed user echo or break rollback/reopen", () => {
  const ui = state(), view = ui.open("a", "v")
  const retract = ui.optimistic("a", { id: "send", text: "draft" })
  ui.receive(terminal())
  ui.open("b", "other"); ui.open("a", "v")
  assert.equal(view.buffer.snapshot()[0].activeSessionId, undefined)
  assert.equal(view.buffer.snapshot()[0].content, "draft")
  retract()
  assert.deepEqual(view.buffer.snapshot(), [])
  const retractConfirmed = ui.optimistic("a", { id: "confirmed", text: "keep" })
  ui.receive(terminal("completed", "a", "confirmed"))
  ui.receive(render([{ type: "user", id: "confirmed", inputId: "confirmed", content: "keep", activeSessionId: "confirmed" }]))
  retractConfirmed()
  assert.equal(view.buffer.snapshot().length, 1)
  assert.equal(view.buffer.snapshot()[0].activeSessionId, undefined)
})
