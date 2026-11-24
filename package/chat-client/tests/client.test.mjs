import { test } from "node:test"
import assert from "node:assert/strict"
import { createChatClientState, createChatSendOwner, createResyncController,
  createHistoryReadiness, composerAvailability } from "../dist/index.js"
import { renderBuffer, reply, render, snapshot, storage, tick } from "./fixtures.mjs"

function state(maxRenderRows = 4) {
  const observed = [], usage = []
  return createChatClientState({ createRenderBuffer: renderBuffer,
    navigation: { open() {} }, activity: { observe: value => observed.push(value), forget() {} },
    contextUsage: { set: value => usage.push(value), values: usage },
    isRow: value => value !== null && typeof value === "object" && typeof value.type === "string",
    maxRenderRows, now: () => 100,
  })
}
const input = (id = "s") => ({ type: "send", id, conversationId: "a", text: "keep this draft", items: {},
  images: [{ id: "asset", mime: "image/png", size: 4 }], mcpMentions: [{ serverId: "m", name: "Tools" }] })
function dispatchOptions(request = async () => ({ accepted: true, sendId: "s" })) {
  return { current: () => ({ owner: "a", viewId: "v" }), running: () => null, isRunning: () => false,
    optimistic: () => () => {}, optimisticCancel: () => () => {}, request,
    waitAccess: () => undefined, status() {}, clearStatus() {}, onNewSend() {}, report(cause) { throw cause } }
}

test("COMPOSER-001 clears only after durable capture and restores pre-ACK failure once", async () => {
  const restored = [], phases = [], store = storage()
  const owner = createChatSendOwner(store, draft => restored.push(draft))
  let acknowledge
  const ack = new Promise(resolve => { acknowledge = resolve })
  const deps = dispatchOptions(request => {
    phases.push(request.method)
    return request.method === "send" ? ack : Promise.resolve({})
  })
  deps.optimistic = () => { phases.push("optimistic"); return () => phases.push("retract") }
  deps.onPrepared = () => {
    assert.match(store.getItem("hh.chat_client.unsettled_sends.v1"), /keep this draft/)
    phases.push("clear")
  }
  const result = owner.dispatch(input(), deps)
  assert.deepEqual(phases, ["optimistic", "clear"])
  await tick()
  owner.terminal("a", "s", "failed", true)
  acknowledge({ accepted: true, sendId: "s" })
  assert.equal(await result, false)
  owner.terminal("a", "s", "failed", true)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].text, input().text)
})

test("COMPOSER-001 uncertain dispatch survives restart and never restores without proof", async () => {
  const store = storage(), restored = []
  const owner = createChatSendOwner(store, draft => restored.push(draft))
  const deps = dispatchOptions(async request => {
    if (request.method === "send") throw Error("connection interrupted")
  })
  deps.report = () => {}
  assert.equal(await owner.dispatch(input(), deps), false)
  owner.recoverOrphans("a", new Set())
  const restarted = createChatSendOwner(store, draft => restored.push(draft))
  restarted.recoverOrphans("a", new Set())
  assert.equal(restored.length, 0)
  restarted.terminal("a", "s", "failed", true)
  assert.equal(restored.length, 1)
})

test("COMPOSER-001 same Send ID in two conversations owns two independent recovery entries", () => {
  const restored = [], owner = createChatSendOwner(storage(), draft => restored.push(draft))
  owner.begin(input())
  owner.begin({ ...input(), conversationId: "b" })
  owner.terminal("a", "s", "failed", true)
  owner.terminal("b", "s", "completed")
  assert.deepEqual(restored.map(draft => draft.conversationId), ["a"])
})

test("headless state has one bounded caller viewport and ignores stale views", () => {
  const ui = state(), first = ui.open("a", "v")
  ui.receive(render([reply("1"), reply("2"), reply("3"), reply("4"), reply("5")]))
  assert.deepEqual(first.buffer.snapshot().map(row => row.id), ["2", "3", "4", "5"])
  ui.receive(render([reply("stale")], "a", "old"))
  assert.equal(first.buffer.snapshot().length, 4)
  const second = ui.open("b", "v2")
  assert.equal(first.buffer, second.buffer)
  assert.deepEqual(second.buffer.snapshot(), [])
  ui.receive(render([reply("wrong-owner")]))
  assert.deepEqual(second.buffer.snapshot(), [])
})

test("first Send promotes the draft buffer in place, preserves its row and ignores stale history", () => {
  const ui = state()
  const buffer = ui.draftBuffer()
  buffer.push({ type: "user", id: "s", inputId: "s", content: "first", timestampMs: 42 })
  const originalClear = buffer.clear
  let clears = 0
  buffer.clear = () => { clears++; originalClear.call(buffer) }
  buffer.reconcileSnapshot = rows => {
    // The production buffer reconciles without a clear notification.
    buffer.trimEnd(buffer.snapshot().length)
    buffer.append(rows)
  }
  const promoted = ui.promoteDraft("a", "v", { id: "s", text: "first" })
  assert.equal(promoted.buffer, buffer)
  assert.equal(ui.current(), promoted)
  assert.equal(buffer.snapshot()[0].timestampMs, 42)
  assert.equal(clears, 0)
  ui.receive(render([reply("stale")], "a", "old"))
  ui.resync(snapshot([]))
  assert.deepEqual(buffer.snapshot().map(row => row.id), ["s"])
  ui.receive({ ...render([]), change: { type: "batch", mutations: [
    { type: "clear" }, { type: "append", items: [
      { type: "user", id: "native-s", inputId: "s", content: "first" }, reply("r")
    ] }
  ] } })
  assert.deepEqual(buffer.snapshot().map(row => row.id), ["native-s", "r"])
  assert.equal(clears, 0)
  ui.resync(snapshot([{ type: "user", id: "native-s", inputId: "s", content: "first" }, reply("r")]))
  assert.deepEqual(buffer.snapshot().map(row => row.id), ["native-s", "r"])
  assert.equal(clears, 0)
})

test("older paging trims the live end, not newly prepended historical rows", () => {
  const ui = state(), view = ui.open("a", "v")
  ui.receive(render([reply("3"), reply("4"), reply("5"), reply("6")]))
  ui.receive({ ...render([]), change: { type: "prepend", items: [reply("1"), reply("2")] } })
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["1", "2", "3", "4"])
})

test("authoritative user echo confirms optimistic Send even if HTTP acknowledgement is lost", () => {
  const ui = state(), view = ui.open("a", "v")
  const retract = ui.optimistic("a", input())
  ui.receive(render([{ type: "user", id: "s", inputId: "s", content: "keep this draft" }, reply("r")]))
  retract()
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["s", "r"])
  ui.resync(snapshot([{ type: "user", id: "s", content: "keep this draft" }, reply("r")]))
  assert.equal(view.buffer.snapshot().length, 2)
})

test("late native user echo and resync keep Send first as tool and reply fragments stream", () => {
  const ui = state(20), view = ui.open("a", "v")
  ui.optimistic("a", { id: "send", text: "run" })
  const thinking = { id: "thinking", type: "thinking", sendId: "send", content: "working" }
  const tool = { id: "tool", type: "tool", sendId: "send", name: "read", payload: {} }
  const reply = { id: "reply", type: "reply", sendId: "send", content: "result" }
  const echoed = { id: "send", inputId: "send", type: "user", content: "run", timestampMs: 101 }
  for (const row of [thinking, tool, reply]) ui.receive(render([row]))
  ui.receive(render([echoed]))
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["send", "thinking", "tool", "reply"])
  // A snapshot produced during the native echo race can contain the user row
  // last even though it has the same immutable Send identity.
  ui.resync(snapshot([thinking, tool, reply, echoed]))
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["send", "thinking", "tool", "reply"])
  ui.receive(render([{ id: "reply-next", type: "reply", sendId: "send", content: "next" }]))
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["send", "thinking", "tool", "reply", "reply-next"])
})

test("full native replacement and cold resync place a late user before its Send rows", () => {
  const ui = state(20), view = ui.open("a", "v")
  const tool = { id: "tool", type: "tool", sendId: "send", name: "read", payload: {} }
  const reply = { id: "reply", type: "reply", sendId: "send", content: "answer" }
  const user = { id: "send", inputId: "send", type: "user", content: "question" }
  ui.receive({ ...render([]), change: { type: "batch", mutations: [
    { type: "clear" }, { type: "append", items: [tool, reply, user] },
  ] } })
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["send", "tool", "reply"])
  ui.resync(snapshot([tool, reply, user]))
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["send", "tool", "reply"])
})

test("uncorrelated legacy stream rows cannot push a mounted native user to resync tail", () => {
  const ui = state(20), view = ui.open("a", "v")
  ui.optimistic("a", { id: "send", text: "run" })
  const thinking = { id: "thinking", type: "thinking", content: "working" }
  const reply = { id: "reply", type: "reply", content: "answer" }
  const echoed = { id: "send", inputId: "send", type: "user", content: "run" }
  ui.receive(render([thinking, reply]))
  ui.receive(render([echoed]))
  ui.resync(snapshot([thinking, reply, echoed]))
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["send", "thinking", "reply"])
  ui.receive({ ...render([]), change: { type: "batch", mutations: [
    { type: "clear" }, { type: "append", items: [thinking, reply, echoed] },
  ] } })
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["send", "thinking", "reply"])
})

test("late snapshots retain protected live rows and never reset a historical page", () => {
  const ui = state(), view = ui.open("a", "v")
  ui.receive(render([reply("r", "new")]))
  ui.resync(snapshot([reply("r", "old")]), { rows: new Set(["r"]), structural: false,
    activities: new Set(), status: false, usage: false, catalog: false })
  assert.equal(view.buffer.snapshot()[0].content, "new")
  ui.resync(snapshot([reply("different")], { atTail: false }))
  assert.equal(view.buffer.snapshot()[0].id, "r")
})

test("cancel intent is provisional until a correlated native row arrives", () => {
  const ui = state(), view = ui.open("a", "v")
  ui.optimisticCancel("a", "s")
  assert.equal(view.buffer.snapshot()[0].id, "ui-cancel-intent:a:s")
  const native = { type: "tool", id: "cancel:a:s:17", name: "cancel", payload: { status: "running" } }
  ui.receive(render([native]))
  assert.deepEqual(view.buffer.snapshot(), [native])
})

test("forget releases failed-Send filtering and maxRenderRows is validated", () => {
  const ui = state(); ui.open("a", "v")
  ui.receive({ type: "activity", activity: { conversationId: "a", sendId: "s", status: "failed", retractUserMessage: true } })
  ui.forget("a"); const view = ui.open("a", "v")
  ui.receive(render([{ type: "user", id: "s", content: "reopened" }]))
  assert.equal(view.buffer.snapshot().length, 1)
  assert.throws(() => state(0), error => error.source === "chat_client" && error.operation === "viewport")
})

test("HTTP acceptance retains recovery backup; only terminal proof releases it", async () => {
  const store = storage(), owner = createChatSendOwner(store, () => assert.fail("unexpected recovery"))
  assert.equal(await owner.dispatch(input(), dispatchOptions()), true)
  assert.match(store.getItem("hh.chat_client.unsettled_sends.v1"), /keep this draft/)
  owner.terminal("other", "s", "completed")
  assert.notEqual(store.getItem("hh.chat_client.unsettled_sends.v1"), "[]")
  owner.terminal("a", "s", "completed")
  assert.equal(store.getItem("hh.chat_client.unsettled_sends.v1"), "[]")
})

test("recovery is headless, preserves uploaded asset IDs and scopes orphan drafts to their owner", () => {
  const store = storage(), recovered = [], sent = input()
  createChatSendOwner(store, () => {}).begin(sent)
  sent.images[0].size = 99
  const restart = createChatSendOwner(store, draft => recovered.push(draft))
  restart.recoverOrphans("other", new Set())
  restart.recoverOrphans("a", new Set(["s"]))
  assert.equal(recovered.length, 0)
  restart.recoverOrphans("a", new Set()); restart.recoverOrphans("a", new Set())
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].images[0].size, 4)
  assert.deepEqual(recovered[0].mcpMentions, [{ serverId: "m", name: "Tools" }])
})

test("storage denial prevents transport dispatch and preserves its original cause", () => {
  const failure = { source: "storage", operation: "write", type: "denied", message: "blocked", data: [{ code: 13 }], causes: [] }
  const owner = createChatSendOwner({ getItem: () => null, setItem() { throw failure } }, () => {})
  const deps = dispatchOptions(() => assert.fail("must not send")), reported = []
  deps.report = cause => reported.push(cause)
  assert.equal(owner.dispatch(input(), deps), false)
  assert.equal(reported[0], failure)
})

test("intervention refuses images and preserves MCP references in text-only requests", async () => {
  const owner = createChatSendOwner(storage(), () => {}), calls = []
  const deps = { ...dispatchOptions(async request => { calls.push(request); return true }), isRunning: () => true }
  assert.equal(owner.dispatch(input(), deps), false)
  const text = { ...input(), images: undefined }
  assert.equal(await owner.dispatch(text, deps), true)
  assert.equal(calls[0].method, "queue_draft")
  assert.match(calls[0].input.text, /server_id: "m"/)
})

test("resync records structural clear separately from ID updates while forwarding live events immediately", async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve }), delivered = [], applied = []
  const controller = createResyncController({ current: () => ({ owner: "a", viewId: "v" }),
    request: () => pending, receive: event => delivered.push(event),
    apply: (value, changes) => applied.push(changes), report: assert.fail })
  controller.resync()
  controller.receive({ ...render([]), change: { type: "clear" } })
  controller.receive(render([reply("r")]))
  assert.equal(delivered.length, 2)
  finish(snapshot()); await tick()
  assert.equal(applied[0].structural, true)
  assert.equal(applied[0].rows.has("r"), true)
  controller.dispose()
})

test("resync tracks only row identities for protocol-specific file changes and preserves application snapshot fields", async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const forwarded = [], applied = []
  const nativeError = {
    source: "native", operation: "undo", type: "system_error", message: "Denied",
    data: [{ code: 5 }], causes: [],
  }
  const fileChanges = {
    id: "change-1", type: "file_changes", conversationId: "a", sendId: "s",
    undo: { history: [{ error: nativeError }] },
  }
  const controller = createResyncController({
    current: () => ({ owner: "a", viewId: "v" }),
    request: () => pending,
    receive: event => forwarded.push(event),
    apply: (value, changes) => applied.push({ value, changes }),
    report: assert.fail,
  })
  controller.resync()
  const nativeRender = { type: "render", conversationId: "a", viewId: "v",
    change: { type: "batch", mutations: [
      { type: "update", id: "already-mounted", item: fileChanges },
      { type: "append", items: [fileChanges] },
    ] } }
  controller.receive(nativeRender)
  controller.receive({ type: "render", conversationId: "other", viewId: "v",
    change: { type: "append", items: [{ id: "foreign" }] } })
  controller.receive({ type: "catalog", conversations: [{ id: "a", title: "Changed" }] })
  controller.receive({ type: "status", conversationId: "a", text: "Working" })
  controller.receive({ type: "terminal_unsandboxed_requested",
    approval: { requestId: "a:s:1:0", commands: ["echo safe?"] } })
  const appSnapshot = { conversationId: "a", viewId: "v", atTail: true,
    rows: [fileChanges], activities: [], status: "Earlier status",
    conversations: [{ id: "a", title: "Earlier" }],
    errorNotices: [{ id: "failure", error: nativeError }] }
  finish(appSnapshot)
  await tick()
  assert.equal(applied.length, 1)
  assert.equal(applied[0].value, appSnapshot)
  assert.equal(applied[0].changes.rows.has("change-1"), true)
  assert.equal(applied[0].changes.rows.has("already-mounted"), true)
  assert.equal(applied[0].changes.rows.has("foreign"), false)
  assert.equal(applied[0].changes.catalog, true)
  assert.equal(applied[0].changes.status, true)
  assert.equal(applied[0].changes.structural, false)
  assert.equal(forwarded[0], nativeRender)
  assert.equal(forwarded.length, 5)
  controller.dispose()
})

test("resync disposal ignores in-flight snapshots without cancelling backend Session", async () => {
  let finish; let requests = 0
  const controller = createResyncController({ current: () => ({ owner: "a", viewId: "v" }),
    request: () => { requests++; return new Promise(resolve => { finish = resolve }) },
    receive: assert.fail, apply: assert.fail, report: assert.fail })
  controller.resync(); controller.resync(); controller.dispose()
  finish(snapshot()); await tick(); controller.resync(); controller.receive(render([]))
  assert.equal(requests, 1)
})

test("readiness requires authoritative reset for the same view; running Sessions remain interruptible", () => {
  const readiness = createHistoryReadiness(); readiness.begin("v")
  assert.equal(readiness.acceptRender("v", { type: "append", items: [] }), false)
  assert.equal(readiness.acceptResync("old"), false)
  assert.equal(readiness.acceptRender("v", { type: "batch", mutations: [{ type: "clear" }, { type: "append", items: [] }] }), true)
  assert.deepEqual(composerAvailability(false, true), { loading: false, canSend: true, canCancel: true })
})


test("stale-view native Cancel cannot consume the current view's provisional intent", () => {
  const ui = state(), view = ui.open("a", "new-view")
  ui.optimisticCancel("a", "s")
  const native = { type: "tool", id: "cancel:a:s:17", name: "cancel", payload: { status: "running" } }
  ui.receive(render([native], "a", "old-view"))
  assert.equal(view.buffer.snapshot()[0].id, "ui-cancel-intent:a:s")
  ui.receive(render([native], "a", "new-view"))
  assert.deepEqual(view.buffer.snapshot(), [native])
})

test("resync clear keeps an older visible page instead of replacing it with a stale tail snapshot", async () => {
  const ui = state(), view = ui.open("a", "v")
  let finish
  const controller = createResyncController({ current: ui.current,
    request: () => new Promise(resolve => { finish = resolve }), receive: ui.receive,
    apply: (value, changes) => ui.resync(value, changes), report: assert.fail })
  controller.resync()
  controller.receive({ ...render([]), change: { type: "batch", direction: "older",
    mutations: [{ type: "clear" }, { type: "append", items: [reply("older-page")] }] } })
  finish(snapshot([reply("stale-tail")])); await tick()
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["older-page"])
  controller.dispose()
})

test("resync coalesces concurrent requests and rejects snapshots from a superseded view", async () => {
  let selected = { owner: "a", viewId: "v" }, finish, requests = 0
  const applied = []
  const controller = createResyncController({ current: () => selected,
    request: () => { requests++; return new Promise(resolve => { finish = resolve }) },
    receive() {}, apply: value => applied.push(value), report: assert.fail })
  controller.resync(); controller.resync(); controller.resync()
  assert.equal(requests, 1)
  selected = { owner: "b", viewId: "v2" }
  finish(snapshot()); await tick()
  assert.equal(applied.length, 0)
  assert.equal(requests, 2)
  finish(snapshot([], { conversationId: "b", viewId: "v2" })); await tick()
  assert.equal(applied.length, 1)
  controller.dispose()
})

test("Send reports the original transport error with causes and does not lose the backup", async () => {
  const store = storage(), owner = createChatSendOwner(store, () => {}, { storageKey: "custom-ledger" })
  const original = { source: "session", operation: "send", type: "dependency_error", message: "failed", data: [],
    causes: [{ source: "native", operation: "request", type: "system_error", message: "root", data: [{ code: 17 }], causes: [] }] }
  const deps = dispatchOptions(async () => { throw original }), reported = []
  deps.report = cause => reported.push(cause)
  assert.equal(await owner.dispatch(input(), deps), false)
  assert.equal(reported[0], original)
  assert.match(store.getItem("custom-ledger"), /keep this draft/)
})


test("malformed recovery JSON retains the parser payload, metadata and six-field cause", () => {
  assert.throws(() => createChatSendOwner({ getItem: () => "{broken", setItem() {} }, () => {}), error => {
    assert.deepEqual(Object.keys(error).sort(), ["source", "operation", "type", "message", "data", "causes"].sort())
    assert.equal(error.operation, "recovery")
    const root = error.causes[0]
    assert.equal(root.operation, "JSON.parse")
    assert.equal(root.data[0].body, "{broken")
    assert.equal(root.data[0].name, "SyntaxError")
    assert.ok(root.data[0].stack)
    return true
  })
})
