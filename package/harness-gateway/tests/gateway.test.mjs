import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openGatewayTransport as openTransport, GatewayFault } from "../dist/gateway.public.js"

const activeAdapters = new Set()
function openGatewayTransport(options) {
  const adapter = openTransport(options)
  activeAdapters.add(adapter)
  return adapter
}

const route = (userId = "user-one", clientId = "desktop", conversationId = "conversation-one") =>
  ({ userId, clientId, conversationId, backendId: "backend-1", streamEpoch: "epoch-1" })

function fixture() {
  const counts = { edit: 0, pause: 0, cancel: 0 }
  const drafts = new Map()
  let deny = false
  let throwEdit = false
  const backend = {
    async editDraft(request) {
      counts.edit++
      if (throwEdit) throw new Error("backend connection lost after possible application")
      if (deny) return { status: "rejected", reason: "draft already submitting" }
      drafts.set(request.draftId, request.text)
      return { status: "applied", text: request.text }
    },
    async pause() { counts.pause++; return { accepted: true } },
    async cancel() { counts.cancel++; return { accepted: true } },
  }
  return {
    counts, drafts, backend, setDeny(value) { deny = value },
    setThrowEdit(value) { throwEdit = value },
  }
}

function dbTest(name, fn) {
  test(name, async () => {
    const directory = mkdtempSync(join(tmpdir(), "hh-gateway-"))
    const file = join(directory, "receipt.sqlite")
    try { await fn(file) }
    finally {
      for (const adapter of activeAdapters) adapter.close()
      activeAdapters.clear()
      rmSync(directory, { force: true, recursive: true })
    }
  })
}

function edit(r, text = "NEW") {
  return { method: "edit_draft", conversationId: r.conversationId, draftId: "draft-1", text }
}

async function forwarded(adapter, r, id, command) {
  const upstream = adapter.publishClientCommand(r, id, command)
  const accepted = await adapter.receiveClientCommand(r, upstream)
  assert.equal(accepted.unresolved, null)
  assert.equal(accepted.settled.length, 1)
  assert.equal(accepted.settled[0].state, "applied")
  const downstream = adapter.replayOutgoing(r, "gateway_to_backend", "0").events.at(-1)
  assert.ok(downstream)
  return { upstream, downstream }
}

dbTest("four independent hops: UI edit waits for applied backend receipt and ordered event", async file => {
  const stub = fixture()
  const gateway = openGatewayTransport({ dbFile: file, backend: stub.backend })
  const desktop = route()
  const mobile = route("user-one", "mobile")
  let desktopDraft = "OLD"
  let mobileDraft = "OLD"

  const { upstream, downstream } = await forwarded(gateway, desktop, "client-edit-1", edit(desktop))
  assert.equal(upstream.sequence, "1")
  assert.equal(downstream.sequence, "1")
  assert.equal(desktopDraft, "OLD")
  assert.equal(stub.drafts.size, 0)
  const result = await gateway.receiveBackendCommand(desktop, downstream)
  assert.equal(result.cursor, "1")
  assert.equal(result.settled[0].state, "applied")
  assert.equal(JSON.parse(result.settled[0].resultJson).status, "applied")
  assert.equal(stub.drafts.get("draft-1"), "NEW")
  assert.equal(desktopDraft, "OLD")

  const first = gateway.publishBackendEvent(desktop, "event-edit", {
    type: "draft_edited", requestId: downstream.messageId, draftId: "draft-1", text: "NEW",
  })
  const second = gateway.publishBackendEvent(desktop, "event-running", {
    type: "session_state", state: "running",
  })
  assert.equal(first.sequence, "1")
  assert.equal(second.sequence, "2")
  const gap = await gateway.receiveBackendEvent(desktop, second, [desktop, mobile])
  assert.equal(gap.stage, "gap")
  assert.equal(gap.cursor, "0")
  assert.equal(gateway.replayOutgoing(desktop, "gateway_to_app", "0").events.length, 0)
  const relay = await gateway.receiveBackendEvent(desktop, first, [desktop, mobile])
  assert.equal(relay.settled.length, 2)
  assert.equal(relay.cursor, "2")
  assert.equal(desktopDraft, "OLD")
  assert.equal(mobileDraft, "OLD")

  const desktopEvents = gateway.replayOutgoing(desktop, "gateway_to_app", "0").events
  const mobileEvents = gateway.replayOutgoing(mobile, "gateway_to_app", "0").events
  assert.deepEqual(desktopEvents.map(p => p.sequence), ["1", "2"])
  assert.deepEqual(mobileEvents.map(p => p.sequence), ["1", "2"])
  assert.equal((await gateway.receiveClientEvent(desktop, desktopEvents[1],
    () => { throw new Error("must not deliver gap") })).stage, "gap")
  assert.equal(desktopDraft, "OLD")
  await gateway.receiveClientEvent(desktop, desktopEvents[0], event => {
    if (event.type === "draft_edited") desktopDraft = event.text
  })
  assert.equal(desktopDraft, "NEW")
  assert.equal(mobileDraft, "OLD")
  await gateway.receiveClientEvent(mobile, mobileEvents[0], event => {
    if (event.type === "draft_edited") mobileDraft = event.text
  })
  assert.equal(mobileDraft, "NEW")
  assert.equal(gateway.incomingCursor(desktop, "gateway_to_app"), "2")
  assert.equal(gateway.incomingCursor(mobile, "gateway_to_app"), "1")
  assert.equal(gateway.incomingCursor(desktop, "app_to_gateway"), "1")
  assert.equal(gateway.incomingCursor(desktop, "gateway_to_backend"), "1")
  assert.equal(gateway.incomingCursor(desktop, "backend_to_gateway"), "2")
  gateway.close()
})

dbTest("backend rejects edit: no draft event, authoritative proof check blocks forged success", async file => {
  const stub = fixture()
  stub.setDeny(true)
  const adapter = openGatewayTransport({ dbFile: file, backend: stub.backend })
  const r = route()
  let ui = "OLD"
  const { downstream } = await forwarded(adapter, r, "reject-edit", edit(r))
  const backend = await adapter.receiveBackendCommand(r, downstream)
  assert.equal(backend.settled[0].state, "rejected")
  assert.equal(stub.drafts.size, 0)
  const forged = adapter.publishBackendEvent(r, "unauthorized-edit", {
    type: "draft_edited", requestId: downstream.messageId, draftId: "draft-1", text: "NEW",
  })
  await assert.rejects(adapter.receiveBackendEvent(r, forged, [r]),
    e => e instanceof GatewayFault && e.type === "missing_backend_proof")
  assert.equal(adapter.incomingCursor(r, "backend_to_gateway"), "0")
  assert.equal(adapter.incomingReceipt(r, "backend_to_gateway", forged.messageId), null)
  assert.equal(adapter.replayOutgoing(r, "gateway_to_app", "0").events.length, 0)
  assert.equal(ui, "OLD")
  adapter.close()
})

dbTest("Stop/Pause receipts are accepted requests, only later backend event indicates state", async file => {
  const stub = fixture()
  const adapter = openGatewayTransport({ dbFile: file, backend: stub.backend })
  const r = route()
  const pause = await forwarded(adapter, r, "pause-1",
    { method: "pause", conversationId: r.conversationId, sendId: "send-1" })
  const stop = await forwarded(adapter, r, "stop-1",
    { method: "cancel", conversationId: r.conversationId })
  await adapter.receiveBackendCommand(r, pause.downstream)
  await adapter.receiveBackendCommand(r, stop.downstream)
  assert.deepEqual(stub.counts, { edit: 0, pause: 1, cancel: 1 })
  for (const command of [pause.downstream, stop.downstream]) {
    const receipt = adapter.incomingReceipt(r, "gateway_to_backend", command.messageId)
    assert.equal(receipt.state, "applied")
    assert.deepEqual(JSON.parse(receipt.resultJson),
      { status: "accepted", accepted: true })
  }
  assert.equal(adapter.replayOutgoing(r, "gateway_to_app", "0").events.length, 0)
  const event = adapter.publishBackendEvent(r, "backend-finalized", {
    type: "session_state", state: "finalized", sendId: "send-1",
  })
  await adapter.receiveBackendEvent(r, event, [r])
  let state = "running"
  await adapter.receiveClientEvent(r,
    adapter.replayOutgoing(r, "gateway_to_app", "0").events[0],
    message => { state = message.state })
  assert.equal(state, "finalized")
  adapter.close()
})

dbTest("duplicate, tampered body, lost ACK and SQLite reopen preserve independent receipts", async file => {
  const stub = fixture()
  const r = route()
  let adapter = openGatewayTransport({ dbFile: file, backend: stub.backend })
  const { upstream, downstream } = await forwarded(adapter, r, "same-edit", edit(r))
  assert.equal((await adapter.receiveClientCommand(r, upstream)).stage, "duplicate")
  assert.equal(adapter.replayOutgoing(r, "gateway_to_backend", "0").events.length, 1)
  const bad = { ...upstream, body: { ...upstream.body, text: "FORGED" } }
  await assert.rejects(adapter.receiveClientCommand(r, bad),
    e => e instanceof GatewayFault && e.type === "body_mismatch")
  await adapter.receiveBackendCommand(r, downstream)
  assert.equal(stub.counts.edit, 1)
  assert.equal((await adapter.receiveBackendCommand(r, downstream)).stage, "duplicate")
  assert.equal(stub.counts.edit, 1)
  assert.equal(adapter.acknowledged(r, "app_to_gateway", "server"), "0")
  assert.equal(adapter.acknowledge(r, "app_to_gateway", "server", "1"), "1")
  adapter.close()

  adapter = openGatewayTransport({ dbFile: file, backend: stub.backend })
  assert.equal(adapter.acknowledged(r, "app_to_gateway", "server"), "1")
  assert.deepEqual(adapter.outgoingReceipt(r, "app_to_gateway", "same-edit"), upstream)
  assert.equal(adapter.incomingReceipt(r, "gateway_to_backend", downstream.messageId).state,
    "applied")
  assert.equal(adapter.replayOutgoing(r, "gateway_to_backend", "0").events.length, 1)
  assert.equal((await adapter.receiveBackendCommand(r, downstream)).stage, "duplicate")
  assert.equal(stub.counts.edit, 1)
  await assert.rejects(adapter.receiveClientCommand(r, {
    ...upstream, sequence: "3", messageId: "same-edit",
  }))
  adapter.close()
})

dbTest("backend throw creates durable processing/unresolved and no blind retry", async file => {
  const stub = fixture()
  stub.setThrowEdit(true)
  const r = route()
  let adapter = openGatewayTransport({ dbFile: file, backend: stub.backend })
  const { downstream } = await forwarded(adapter, r, "crash-on-edit", edit(r))
  await assert.rejects(adapter.receiveBackendCommand(r, downstream), /backend connection lost/)
  assert.equal(stub.counts.edit, 1)
  assert.equal(adapter.incomingReceipt(r, "gateway_to_backend", downstream.messageId).state,
    "processing")
  assert.equal(adapter.incomingCursor(r, "gateway_to_backend"), "0")
  adapter.close()

  stub.setThrowEdit(false)
  adapter = openGatewayTransport({ dbFile: file, backend: stub.backend })
  const unresolved = await adapter.receiveBackendCommand(r, downstream)
  assert.equal(unresolved.unresolved.state, "processing")
  assert.equal(unresolved.cursor, "0")
  assert.equal(stub.counts.edit, 1)
  assert.equal(adapter.incomingReceipt(r, "gateway_to_backend", downstream.messageId).state,
    "processing")
  adapter.close()
})

dbTest("classifier cannot fabricate a settled rejection or discard malformed HHError", async file => {
  const cases = [
    {
      cause: Error("transport was lost"),
      classified: {
        kind: "definitive_rejection",
        error: {
          source: "chat_workspace", operation: "edit_draft", type: "state_error",
          message: "not actually received", data: [], causes: [],
        },
      },
      rejectedWith: /transport was lost/,
    },
    {
      cause: {
        source: "chat_workspace", operation: "edit_draft", type: "state_error",
        message: "broken error", data: [], causes: [{ incomplete: true }],
      },
      rejectedWith: error => error instanceof GatewayFault && error.type === "invalid_backend_result",
    },
  ]
  for (const [i, scenario] of cases.entries()) {
    const r = route("untrusted-" + i)
    let invoked = 0
    const adapter = openGatewayTransport({
      dbFile: file,
      backend: {
        async editDraft() { invoked++; throw scenario.cause },
        async pause() { return { accepted: true } },
        async cancel() { return { accepted: true } },
      },
      classifyBackendFailure: () => scenario.classified ?? {
        kind: "definitive_rejection", error: scenario.cause,
      },
    })
    try {
      const { downstream } = await forwarded(adapter, r, "edit-" + i, edit(r))
      await assert.rejects(adapter.receiveBackendCommand(r, downstream), scenario.rejectedWith)
      assert.equal(invoked, 1)
      assert.equal(adapter.incomingCursor(r, "gateway_to_backend"), "0")
      assert.equal(adapter.incomingReceipt(r, "gateway_to_backend", downstream.messageId).state,
        "processing")
      const unresolved = await adapter.receiveBackendCommand(r, downstream)
      assert.equal(unresolved.unresolved.state, "processing")
      assert.equal(invoked, 1)
    } finally { adapter.close() }
  }
})

dbTest("isolation for cross-user, cross-conversation and cross-device envelopes", async file => {
  const stub = fixture()
  const adapter = openGatewayTransport({ dbFile: file, backend: stub.backend })
  const userA = route()
  const userB = route("user-two", "mobile")
  const anotherConversation = route("user-one", "desktop", "conversation-two")
  const { upstream, downstream } = await forwarded(adapter, userA, "a", edit(userA))
  const own = adapter.publishClientCommand(userB, "b", edit(userB, "B"))
  assert.equal(own.sequence, "1")
  assert.notEqual(own.streamId, upstream.streamId)
  await assert.rejects(adapter.receiveClientCommand(userB, upstream),
    e => e instanceof GatewayFault && e.type === "scope_mismatch")
  await assert.rejects(adapter.receiveClientCommand(anotherConversation, upstream),
    e => e instanceof GatewayFault && e.type === "scope_mismatch")
  await adapter.receiveBackendCommand(userA, downstream)
  const event = adapter.publishBackendEvent(userA, "edited", {
    type: "draft_edited", requestId: downstream.messageId, draftId: "draft-1", text: "NEW",
  })
  await assert.rejects(adapter.receiveBackendEvent(userA, event, [userA, userB]),
    e => e instanceof GatewayFault && e.type === "scope_mismatch")
  assert.equal(adapter.incomingCursor(userA, "backend_to_gateway"), "0")
  assert.equal(adapter.outgoingReceipt(userB, "gateway_to_app", "edited"), null)
  assert.equal(adapter.incomingReceipt(userB, "gateway_to_backend", downstream.messageId), null)
  assert.equal(adapter.replayOutgoing(userB, "gateway_to_backend", "0").events.length, 0)
  adapter.close()
})

dbTest("blocked backend callback does not prevent an independent Stop stream", async file => {
  let releaseEdit
  const waiting = new Promise(resolve => { releaseEdit = resolve })
  let entered
  const enteredPromise = new Promise(resolve => { entered = resolve })
  let edits = 0
  let stops = 0
  const adapter = openGatewayTransport({ dbFile: file, backend: {
    async editDraft(request) {
      edits++
      entered()
      await waiting
      return { status: "applied", text: request.text }
    },
    async pause() { return { accepted: true } },
    async cancel() { stops++; return { accepted: true } },
  } })
  const a = { ...route("user-one"), priorityLane: "intervention" }
  const b = { ...route("user-one"), priorityLane: "stop" }
  const first = await forwarded(adapter, a, "edit", edit(a))
  const pendingEdit = adapter.receiveBackendCommand(a, first.downstream)
  await enteredPromise
  const second = await forwarded(adapter, b, "stop",
    { method: "cancel", conversationId: b.conversationId })
  const acceptedStop = await adapter.receiveBackendCommand(b, second.downstream)
  assert.equal(acceptedStop.settled[0].state, "applied")
  assert.notEqual(first.downstream.streamId, second.downstream.streamId)
  assert.equal(stops, 1)
  assert.equal(edits, 1)
  releaseEdit()
  await pendingEdit
  assert.throws(() => adapter.publishClientCommand(b, "wrong-lane", edit(b)),
    e => e instanceof GatewayFault && e.type === "scope_mismatch")
  adapter.close()
})

function initialTextSend(r, text = "Xin chào 🌍") {
  return { method: "send", conversationId: r.conversationId,
    input: { type: "send", id: "native-send-1", conversationId: r.conversationId,
      text, items: { model_id: "gpt/6", access: "none" } } }
}

function queueDraft(r, id = "draft-queue-1", text = "Chèn câu hỏi ✅") {
  return { method: "queue_draft", conversationId: r.conversationId,
    input: { id, conversationId: r.conversationId, text } }
}
function removeDraft(r, draftId = "draft-queue-1") {
  return { method: "remove_draft", conversationId: r.conversationId, draftId }
}

dbTest("native Draft queue/remove P1: exact 4-hop durable receipts, duplicates and reopen are read-only", async file => {
  const calls = []
  const r = { ...route(), priorityLane: "intervention" }
  const backend = { ...fixture().backend,
    async queueDraft(request) {
      calls.push(["queue", request])
      return { type: "intervention", status: "queued", ...request.input }
    },
    async removeDraft(request) { calls.push(["remove", request]); return { removed: true } },
  }
  let gateway = openGatewayTransport({ dbFile: file, backend })
  const queue = queueDraft(r, "draft-1", "Nội dung 🧭")
  const initial = gateway.publishClientCommand(r, "outer-draft-1", queue)
  assert.deepEqual(gateway.publishClientCommand(r, "outer-draft-1", queue), initial)
  assert.throws(() => gateway.publishClientCommand(r, "outer-draft-1", queueDraft(r, "draft-1", "changed")))
  assert.equal((await gateway.receiveClientCommand(r, initial)).settled.length, 1)
  const outgoing = gateway.replayOutgoing(r, "gateway_to_backend", "0").events[0]
  assert.equal(outgoing.body.method, "queue_draft")
  assert.deepEqual(Object.keys(outgoing.body).sort(),
    ["method", "conversationId", "input", "requestId"].sort())
  const accepted = await gateway.receiveBackendCommand(r, outgoing)
  assert.equal(accepted.settled[0].state, "applied")
  assert.deepEqual(JSON.parse(accepted.settled[0].resultJson), {
    status: "queued", type: "intervention", id: "draft-1",
    conversationId: r.conversationId, text: "Nội dung 🧭",
  })
  assert.equal(gateway.incomingCursor(r, "gateway_to_backend"), "1")
  assert.equal(gateway.replayOutgoing(r, "gateway_to_app", "0").events.length, 0,
    "Queue receipt cannot synthesize a real native draft event")

  const remove = gateway.publishClientCommand(r, "outer-remove-1", removeDraft(r, "draft-1"))
  assert.equal(remove.sequence, "2")
  await gateway.receiveClientCommand(r, remove)
  const removing = gateway.replayOutgoing(r, "gateway_to_backend", "1").events[0]
  assert.equal(removing.sequence, "2")
  assert.equal(removing.body.draftId, "draft-1")
  const removed = await gateway.receiveBackendCommand(r, removing)
  assert.deepEqual(JSON.parse(removed.settled[0].resultJson), {
    status: "removed", removed: true, draftId: "draft-1",
  })
  assert.deepEqual(calls.map(([method]) => method), ["queue", "remove"])
  assert.equal(calls[0][1].requestId, outgoing.messageId)
  assert.equal(calls[1][1].requestId, removing.messageId)
  gateway.close()
  gateway = openGatewayTransport({ dbFile: file, backend })
  assert.equal((await gateway.receiveBackendCommand(r, outgoing)).stage, "duplicate")
  assert.equal((await gateway.receiveBackendCommand(r, removing)).stage, "duplicate")
  assert.equal(calls.length, 2)
  assert.equal(gateway.incomingCursor(r, "gateway_to_backend"), "2")
  gateway.close()
})

dbTest("Draft command validates UTF-8 budgets, surrogate pairs and exact fields before journal", async file => {
  const backend = { ...fixture().backend,
    async queueDraft() { throw Error("must not call backend") },
    async removeDraft() { throw Error("must not call backend") },
  }
  const r = { ...route(), priorityLane: "intervention" }
  const gateway = openGatewayTransport({ dbFile: file, backend })
  const invalid = [
    { ...queueDraft(r), input: { ...queueDraft(r).input, text: " " } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, id: "" } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, id: "a\0b" } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, id: "á".repeat(129) } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, id: "\ud800" } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, text: "\udc00" } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, text: "x".repeat(65537) } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, text: "😀".repeat(16385) } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, text: "x\0" } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, conversationId: "foreign" } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, items: { model_id: "fake" } } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, images: [] } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, mcpMentions: [] } },
    { ...queueDraft(r), input: { ...queueDraft(r).input, type: "send" } },
    { ...queueDraft(r), unexpected: 1 },
    { ...queueDraft(r), priorityLane: "stop" },
    { ...removeDraft(r), draftId: "\ud800" },
    { ...removeDraft(r), draftId: "🚀".repeat(65) },
    { ...removeDraft(r), sendId: "not-draft" },
  ]
  for (const [index, command] of invalid.entries())
    assert.throws(() => gateway.publishClientCommand(r, "invalid-" + index, command),
      error => ["invalid_argument", "scope_mismatch"].includes(error.type), JSON.stringify(command).slice(0, 120))
  assert.equal(gateway.replayOutgoing(r, "app_to_gateway", "0").events.length, 0)
  assert.doesNotThrow(() => gateway.publishClientCommand(r, "valid-budget", queueDraft(r,
    "á".repeat(128), "😀".repeat(16384))))
  gateway.close()
})

dbTest("native Draft missing optional port, invalid reply and network error stay durable unresolved", async file => {
  for (const [index, method] of ["queue_draft", "remove_draft"].entries()) {
    const r = { ...route("user-missing-" + index), priorityLane: "intervention" }
    let gateway = openGatewayTransport({ dbFile: file, backend: fixture().backend })
    const command = method === "queue_draft" ? queueDraft(r) : removeDraft(r)
    const { downstream } = await forwarded(gateway, r, "missing-" + index, command)
    await assert.rejects(gateway.receiveBackendCommand(r, downstream), issue => issue.type === "unsupported_operation")
    assert.equal(gateway.incomingReceipt(r, "gateway_to_backend", downstream.messageId).state, "processing")
    gateway.close()
    gateway = openGatewayTransport({ dbFile: file, backend: {
      ...fixture().backend,
      async queueDraft() { throw Error("must not reissue queue") },
      async removeDraft() { throw Error("must not reissue remove") },
    } })
    assert.equal((await gateway.receiveBackendCommand(r, downstream)).unresolved.state, "processing")
    gateway.close()
  }
})

dbTest("mismatched native Draft receipts cannot settle or fabricate Backend event proof", async file => {
  const r = { ...route(), priorityLane: "intervention" }
  let invoked = 0
  const backend = { ...fixture().backend,
    async queueDraft(request) { invoked++; return { type: "intervention", id: request.input.id,
      conversationId: request.conversationId, text: "forged", status: "queued" } },
    async removeDraft() { invoked++; return { removed: false } },
  }
  let gateway = openGatewayTransport({ dbFile: file, backend })
  const first = await forwarded(gateway, r, "mismatch-queue", queueDraft(r))
  await assert.rejects(gateway.receiveBackendCommand(r, first.downstream), issue => issue.type === "invalid_backend_result")
  assert.equal(gateway.incomingReceipt(r, "gateway_to_backend", first.downstream.messageId).state, "processing")
  gateway.close()
  gateway = openGatewayTransport({ dbFile: file, backend })
  assert.equal((await gateway.receiveBackendCommand(r, first.downstream)).unresolved.state, "processing")
  assert.equal(invoked, 1)
  gateway.close()
})

dbTest("text-only Send persists admission proof, retains native ID, deduplicates outer request after reopen", async file => {
  const calls = []
  const backend = { ...fixture().backend,
    async send(input) {
      calls.push(input)
      return { accepted: true, sendId: input.input.id }
    },
  }
  const r = { ...route(), priorityLane: "start" }
  let adapter = openGatewayTransport({ dbFile: file, backend })
  const command = initialTextSend(r)
  const first = adapter.publishClientCommand(r, "outer-send-id", command)
  const same = adapter.publishClientCommand(r, "outer-send-id", command)
  assert.deepEqual(first, same)
  assert.equal(first.bodyHash, same.bodyHash)
  assert.throws(() => adapter.publishClientCommand(r, "outer-send-id", initialTextSend(r, "changed")))
  await assert.rejects(adapter.receiveClientCommand(
    { ...r, userId: "foreign-user" }, first), e => e.type === "scope_mismatch")
  const accepted = await adapter.receiveClientCommand(r, first)
  assert.equal(accepted.settled[0].state, "applied")
  const outbound = adapter.replayOutgoing(r, "gateway_to_backend", "0").events
  assert.equal(outbound.length, 1)
  const native = outbound[0]
  assert.equal(native.body.requestId, native.messageId)
  assert.notEqual(native.messageId, "outer-send-id")
  assert.equal(native.body.input.id, "native-send-1")
  assert.deepEqual(Object.keys(native.body).sort(),
    ["method", "conversationId", "input", "requestId"].sort())
  const result = await adapter.receiveBackendCommand(r, native)
  assert.equal(result.settled[0].state, "applied")
  assert.deepEqual(JSON.parse(result.settled[0].resultJson),
    { accepted: true, sendId: "native-send-1", status: "accepted" })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    userId: r.userId, requestId: native.messageId,
    conversationId: r.conversationId, input: command.input,
  })
  assert.equal(adapter.replayOutgoing(r, "backend_to_gateway", "0").events.length, 0)
  assert.equal(adapter.replayOutgoing(r, "gateway_to_app", "0").events.length, 0)
  assert.equal((await adapter.receiveClientCommand(r, first)).stage, "duplicate")
  assert.equal((await adapter.receiveBackendCommand(r, native)).stage, "duplicate")
  adapter.close()

  adapter = openGatewayTransport({ dbFile: file, backend })
  const again = adapter.publishClientCommand(r, "outer-send-id", command)
  assert.deepEqual(again, first)
  assert.equal((await adapter.receiveClientCommand(r, again)).stage, "duplicate")
  assert.equal((await adapter.receiveBackendCommand(r, native)).stage, "duplicate")
  assert.equal(adapter.incomingCursor(r, "gateway_to_backend"), "1")
  assert.equal(calls.length, 1, "Native Send must not replay on duplicate/reopen")
  adapter.close()
})

dbTest("Send rejected receipt stays rejected; uncertain native reply remains durable processing after reopen", async file => {
  let attempts = 0
  const rejectedBackend = { ...fixture().backend,
    async send(input) { attempts++; return { accepted: false, sendId: input.input.id, reason: "busy" } },
  }
  const r = { ...route(), priorityLane: "start" }
  let adapter = openGatewayTransport({ dbFile: file, backend: rejectedBackend })
  const first = adapter.publishClientCommand(r, "outer-rejected", initialTextSend(r))
  await adapter.receiveClientCommand(r, first)
  const backendPacket = adapter.replayOutgoing(r, "gateway_to_backend", "0").events[0]
  const denied = await adapter.receiveBackendCommand(r, backendPacket)
  assert.equal(denied.settled[0].state, "rejected")
  assert.deepEqual(JSON.parse(denied.settled[0].resultJson),
    { accepted: false, sendId: "native-send-1", reason: "busy", status: "rejected" })
  assert.equal(attempts, 1)
  adapter.close()

  let lost = 0
  adapter = openGatewayTransport({ dbFile: file, backend: {
    ...fixture().backend,
    async send() { lost++; throw Error("lost ACK after native admission") },
  } })
  const next = adapter.publishClientCommand(r, "outer-unknown", initialTextSend(r, "another text"))
  await adapter.receiveClientCommand(r, next)
  const unknown = adapter.replayOutgoing(r, "gateway_to_backend", "1").events[0]
  await assert.rejects(adapter.receiveBackendCommand(r, unknown), /lost ACK/)
  assert.equal(adapter.incomingReceipt(r, "gateway_to_backend", unknown.messageId).state,
    "processing")
  assert.equal(adapter.incomingCursor(r, "gateway_to_backend"), "1")
  adapter.close()
  adapter = openGatewayTransport({ dbFile: file, backend: {
    ...fixture().backend,
    async send() { lost++; return { accepted: true, sendId: "native-send-1" } },
  } })
  assert.equal((await adapter.receiveBackendCommand(r, unknown)).unresolved.state, "processing")
  assert.equal((await adapter.receiveClientCommand(r, next)).stage, "duplicate")
  assert.equal(lost, 1, "Native Send must not be retried after unknown result")
  adapter.close()
})

dbTest("Send rejects rich attachments, forged scopes, invalid UTF-8 and oversized text before durable admission", async file => {
  const backend = { ...fixture().backend,
    async send() { throw Error("must not be invoked") },
  }
  const adapter = openGatewayTransport({ dbFile: file, backend })
  const r = { ...route(), priorityLane: "start" }
  const original = initialTextSend(r)
  const input = original.input
  const invalid = [
    { ...original, userId: "another-user" },
    { ...original, priorityLane: "stop" },
    { ...original, input: { ...input, images: [] } },
    { ...original, input: { ...input, mcpMentions: [] } },
    { ...original, input: { ...input, viewId: "forged" } },
    { ...original, input: { ...input, items: { ...input.items, extra: true } } },
    { ...original, input: { ...input, items: { model_id: "" } } },
    { ...original, input: { ...input, text: "" } },
    { ...original, input: { ...input, text: "\ud800" } },
    { ...original, input: { ...input, text: "x".repeat(32769) } },
    { ...original, input: { ...input, text: "\0" } },
    { ...original, input: { ...input, conversationId: "foreign-conversation" } },
    { ...original, input: { ...input, id: "native id with spaces" } },
    { ...original, input: { ...input, type: "image" } },
    { ...original, backendId: "other-backend" },
  ]
  for (const command of invalid) {
    assert.throws(() => adapter.publishClientCommand(r, "forged", command),
      e => e instanceof GatewayFault && (e.type === "invalid_argument" || e.type === "scope_mismatch"))
  }
  assert.equal(adapter.replayOutgoing(r, "app_to_gateway", "0").events.length, 0)
  adapter.close()
})
