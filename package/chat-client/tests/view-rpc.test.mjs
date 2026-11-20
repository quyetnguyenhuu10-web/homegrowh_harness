import assert from "node:assert/strict"
import { test } from "node:test"
import { createChatClientState, createClientViewRpc } from "../dist/index.js"
import { renderBuffer, reply } from "./fixtures.mjs"

const VIEW = "view-12345678-1234-4234-8234-123456789abc"
const OWNER = "owner-conversation"
const command = { type: "page", requestId: 1, direction: "older" }
const owner = { conversationId: OWNER, viewId: VIEW }
const openReply = { ...owner, state: "opened", selection: { model_id: "provider/model" } }
function pageReply(input) {
  return { type: "batch", direction: input.page.direction,
    response: { requestId: input.page.requestId, hasMore: false, hasOlder: false, hasNewer: true },
    mutations: [{ type: "prepend", items: [reply("history-" + input.page.requestId)] }] }
}
function snapshot(input) {
  return { ...input, atTail: false, rows: [reply("snapshot")], activities: [],
    conversations: [], status: "" }
}
function fixture(overrides = {}) {
  const calls = []
  const native = {
    async open(input) { calls.push({ method: "open", input }); return openReply },
    async page(input) { calls.push({ method: "page", input }); return pageReply(input) },
    async resync(input) { calls.push({ method: "resync", input }); return snapshot(input) },
    async release(input) { calls.push({ method: "release", input }); return { revoked: true, nativeCleanup: "applied" } },
    ...overrides,
  }
  const ui = createChatClientState({
    createRenderBuffer: renderBuffer,
    navigation: { open() {} }, activity: { observe() {}, forget() {} },
    contextUsage: { set() {} },
    isRow: value => !!value && typeof value === "object" && value.type === "reply"
      && typeof value.content === "string",
    maxRenderRows: 120,
  })
  const view = ui.open(OWNER, VIEW)
  const rpc = createClientViewRpc({
    conversationId: OWNER, port: native,
    applyPage: change => ui.receive({ type: "render", ...owner, change }),
    applyResync: value => ui.resync(value),
  })
  return { rpc, ui, view, calls, native }
}

test("server-owned View ID opens once, Native page applied through existing ClientState, resync and release", async () => {
  const { rpc, view, calls } = fixture()
  assert.deepEqual(await rpc.open(), {
    ...owner, selection: { model_id: "provider/model" },
  })
  const first = await rpc.page(command)
  assert.equal(first.response.requestId, 1)
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["history-1"])
  const second = await rpc.resync()
  assert.equal(second.viewId, VIEW)
  assert.equal(second.atTail, false)
  assert.deepEqual(view.buffer.snapshot().map(row => row.id), ["history-1"],
    "Original ClientState preserves historical window on stale resync")
  assert.deepEqual(await rpc.release(), { revoked: true, nativeCleanup: "applied" })
  assert.deepEqual(calls.map(call => call.method), ["open", "page", "resync", "release"])
  assert.deepEqual(calls[1].input, { ...owner, page: command })
  assert.equal(rpc.current().state, "released")
  await assert.rejects(rpc.page({ ...command, requestId: 2 }),
    issue => issue.type === "reconcile_required")
})

test("open loses ACK after a real server mutation: no duplicate open or guessed View ID", async () => {
  let opens = 0
  const { rpc } = fixture({
    async open() { opens++; throw Error("HTTP ACK lost") },
  })
  await assert.rejects(rpc.open(), /HTTP ACK lost/)
  assert.deepEqual(rpc.current(), {
    conversationId: OWNER, viewId: null, state: "uncertain", busy: false,
  })
  await assert.rejects(rpc.open(), issue => issue.type === "reconcile_required")
  assert.equal(opens, 1)
})

test("lost Native Page ACK freezes all subsequent pages, resync cannot clear uncertainty", async () => {
  let pageCalls = 0
  const { rpc, calls } = fixture({
    async page() { pageCalls++; throw Error("Socket lost after Native page applied") },
  })
  await rpc.open()
  await assert.rejects(rpc.page(command), /Socket lost/)
  assert.equal(rpc.current().state, "uncertain")
  await assert.rejects(rpc.page({ ...command, requestId: 2 }),
    issue => issue.type === "reconcile_required")
  await rpc.resync()
  assert.equal(rpc.current().state, "uncertain")
  assert.equal(pageCalls, 1)
  await rpc.release()
  assert.deepEqual(calls.map(call => call.method), ["open", "resync", "release"])
})

test("wrong direction, pageId or hasOlder proof cannot touch UI; no page retry", async () => {
  const mutations = [
    request => ({ ...pageReply(request), direction: "newer" }),
    request => ({ ...pageReply(request),
      response: { ...pageReply(request).response, requestId: 999 } }),
    request => ({ ...pageReply(request),
      response: { requestId: 1, hasMore: true } }),
  ]
  for (const bad of mutations) {
    let pages = 0
    const { rpc, view } = fixture({ async page(input) { pages++; return bad(input) } })
    await rpc.open()
    await assert.rejects(rpc.page(command), issue => issue.type === "unknown_outcome")
    assert.equal(view.buffer.snapshot().length, 0)
    await assert.rejects(rpc.page({ ...command, requestId: 2 }),
      issue => issue.type === "reconcile_required")
    assert.equal(pages, 1)
  }
})

test("all completed Page IDs stay used while other IDs work; page apply failure is irreversible", async () => {
  const first = fixture()
  await first.rpc.open()
  await first.rpc.page(command)
  await assert.rejects(first.rpc.page(command), issue => issue.type === "duplicate_identity")
  await first.rpc.page({ ...command, requestId: 2 })
  assert.deepEqual(first.calls.filter(call => call.method === "page").map(call =>
    call.input.page.requestId), [1, 2])
  const second = createClientViewRpc({
    conversationId: OWNER, port: first.native,
    applyPage: () => { throw Error("React buffer rejected malformed row") },
    applyResync: () => {},
  })
  await second.open()
  await assert.rejects(second.page(command), /React buffer rejected/)
  assert.equal(second.current().state, "uncertain")
  await assert.rejects(second.page({ ...command, requestId: 2 }),
    issue => issue.type === "reconcile_required")
})

test("lost release ACK is terminal local revoke, no later Page, read or retry", async () => {
  let releases = 0
  const { rpc } = fixture({
    async release() { releases++; throw Error("Backend cleanup ACK unknown") },
  })
  await rpc.open()
  await assert.rejects(rpc.release(), /Backend cleanup ACK unknown/)
  assert.equal(rpc.current().state, "released")
  await assert.rejects(rpc.release(), issue => issue.type === "closed")
  await assert.rejects(rpc.resync(), issue => issue.type === "unavailable")
  assert.equal(releases, 1)
})

test("forged open, foreign resync and malformed requests fail closed", async () => {
  const malformed = fixture({
    async open() { return { ...openReply, viewId: "attacker-supplied-plain-view" } },
  })
  await assert.rejects(malformed.rpc.open(), issue => issue.type === "unknown_outcome")
  assert.equal(malformed.rpc.current().state, "uncertain")
  const ownerMismatch = fixture({
    async resync() { return snapshot({ ...owner, viewId: "foreign-view" }) },
  })
  await ownerMismatch.rpc.open()
  await assert.rejects(ownerMismatch.rpc.resync(), issue => issue.type === "invalid_response")
  for (const invalid of [
    { ...command, direction: "sideways" },
    { ...command, requestId: 0 },
    { ...command, requestId: 2.7 },
    { ...command, backendId: "forged" },
  ]) {
    await assert.rejects(ownerMismatch.rpc.page(invalid),
      issue => issue.type === "invalid_argument")
  }
})

test("Server Gateway View UUID v8 retains the exact SDK View identity contract", async () => {
  const gatewayView = "view-12345678-1234-8234-8234-123456789abc"
  const rpc = createClientViewRpc({
    conversationId: OWNER,
    port: {
      async open() { return { viewId: gatewayView, conversationId: OWNER,
        state: "opened", selection: { model_id: "provider/model" } } },
      async page() { throw Error("No Page required") },
      async resync() { throw Error("No resync required") },
      async release() { return { revoked: true, nativeCleanup: "applied" } },
    },
    applyPage() {}, applyResync() {},
  })
  assert.equal((await rpc.open()).viewId, gatewayView)
  assert.equal(rpc.current().viewId, gatewayView)
  assert.equal((await rpc.release()).revoked, true)
})
