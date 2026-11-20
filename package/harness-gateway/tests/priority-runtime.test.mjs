import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openGatewayTransport } from "../dist/gateway.public.js"
import { GatewayPriorityFault, openPriorityGatewayRuntime } from "../dist/priority_runtime.public.js"

const route = (clientId = "desktop", userId = "user1") =>
  ({ userId, clientId, conversationId: "conversation1",
    backendId: "backend1", streamEpoch: "epoch1" })
const ranked = (baseRoute, priorityLane) => ({ ...baseRoute, priorityLane })
const edit = (r, text = "v2") => ({
  method: "edit_draft", conversationId: r.conversationId, draftId: "draft1", text,
})
const pause = r => ({
  method: "pause", conversationId: r.conversationId, sendId: "send1",
})
const stop = r => ({ method: "cancel", conversationId: r.conversationId })
const send = (r, id = "native-send-1") => ({ method: "send", conversationId: r.conversationId,
  input: { type: "send", id, conversationId: r.conversationId, text: "Text only ✅",
    items: { model_id: "gpt/6", access: "none" } } })
const queueDraft = (r, id = "queued-draft-1") => ({ method: "queue_draft",
  conversationId: r.conversationId,
  input: { id, conversationId: r.conversationId, text: "Intervene ✅" } })
const removeDraft = (r, draftId = "queued-draft-1") => ({
  method: "remove_draft", conversationId: r.conversationId, draftId,
})
const failure = type => error => error instanceof GatewayPriorityFault && error.type === type

async function scenario(name, run, configure = () => ({}), scheduler) {
  await test(name, async () => {
    const directory = mkdtempSync(join(tmpdir(), "hh-priority-runtime-"))
    const dbFile = join(directory, "gateway.sqlite")
    const events = []
    const calls = []
    const backend = {
      async editDraft(request) {
        calls.push("edit:" + request.text)
        return { status: "applied", text: request.text }
      },
      async pause(request) {
        calls.push("pause:" + request.sendId)
        return { accepted: true, sendId: request.sendId }
      },
      async cancel(request) {
        calls.push("stop:" + request.requestId)
        return { accepted: true, sendId: "send1" }
      },
      ...configure({ calls }),
    }
    const transport = openGatewayTransport({ dbFile, backend })
    const gateway = openPriorityGatewayRuntime({
      transport, scheduler,
      applyClientEvent: async (r, event) => { events.push({ clientId: r.clientId, event }) },
    })
    try { await run({ gateway, transport, backend, calls, events }) }
    finally {
      if (gateway.stats().queued === 0) gateway.close()
      else transport.close() // Explicitly unresolved test: journal keeps processing proof.
      rmSync(directory, { recursive: true, force: true })
    }
  })
}
async function dispatch(gateway, direction, expected) {
  const result = await gateway.dispatchOne(direction)
  assert.ok(result, "Expected ready " + (direction ?? "any") + " transport claim")
  if (expected) assert.equal(result.claim.priority, expected)
  return result
}
async function pump(gateway, direction) {
  const results = []
  for (;;) {
    const next = await gateway.dispatchOne(direction)
    if (next === null) return results
    results.push(next)
    assert.ok(results.length < 1000, "bounded dispatch loop")
  }
}
function outbound(gateway, r, lane) {
  return gateway.replayOutgoing(ranked(r, lane), "gateway_to_backend", "0").events
}
async function forward(gateway, r, id, command) {
  const admitted = gateway.submitClientCommand(r, id, command)
  assert.equal(admitted.sequence, "1")
  const app = await dispatch(gateway, "app_to_gateway")
  assert.equal(app.progress.settled[0].state, "applied")
  const backend = await dispatch(gateway, "gateway_to_backend")
  return { admitted, app, backend }
}

let releaseBlockedEdit
await scenario("PRI-006: Stop overtakes backend-blocked Edit in another independently sequenced lane",
  async ({ gateway, calls }) => {
    const r = route()
    const editRef = gateway.submitClientCommand(r, "edit1", edit(r, "blocked"))
    assert.equal(editRef.priority, "P1")
    await dispatch(gateway, "app_to_gateway", "P1")
    const blockedEdit = gateway.dispatchOne("gateway_to_backend")
    // backend.editDraft has been invoked but has not resolved its real result.
    for (let i = 0; i < 8 && !calls.includes("edit:blocked"); i++)
      await Promise.resolve()
    assert.ok(calls.includes("edit:blocked"))
    const stopRef = gateway.submitClientCommand(r, "stop1", stop(r))
    assert.equal(stopRef.priority, "P0")
    assert.notEqual(stopRef.streamId, editRef.streamId)
    await dispatch(gateway, "app_to_gateway", "P0")
    const urgent = await dispatch(gateway, "gateway_to_backend", "P0")
    assert.equal(urgent.progress.settled[0].state, "applied")
    assert.ok(calls.some(value => value.startsWith("stop:")))
    assert.equal(gateway.stats().inFlight, 1)
    releaseBlockedEdit({ status: "applied", text: "blocked" })
    assert.equal((await blockedEdit).claim.priority, "P1")
    assert.equal(gateway.stats().queued, 0)
    assert.equal(gateway.incomingCursor(ranked(r, "stop"), "gateway_to_backend"), "1")
    assert.equal(gateway.incomingCursor(ranked(r, "intervention"), "gateway_to_backend"), "1")
  }, ({ calls }) => ({
    editDraft(request) {
      calls.push("edit:" + request.text)
      return new Promise(resolve => { releaseBlockedEdit = resolve })
    },
  }))

await scenario("PRI-001/004: request priority and backend-authoritative event priority both ways",
  async ({ gateway, events }) => {
    const desktop = route()
    const mobile = route("mobile")
    gateway.submitClientCommand(desktop, "edit1", edit(desktop))
    gateway.submitClientCommand(desktop, "pause1", pause(desktop))
    gateway.submitClientCommand(desktop, "stop1", stop(desktop))
    assert.deepEqual((await pump(gateway, "app_to_gateway")).map(x => x.claim.priority),
      ["P0", "P1", "P2"])
    assert.deepEqual((await pump(gateway, "gateway_to_backend")).map(x => x.claim.priority),
      ["P0", "P1", "P2"])
    const backendStop = outbound(gateway, desktop, "stop")[0]
    const backendEdit = outbound(gateway, desktop, "intervention")[0]
    const backendPause = outbound(gateway, desktop, "pause")[0]
    assert.ok(backendStop && backendEdit && backendPause)
    const priorities = [
      gateway.publishAuthoritativeEvent(desktop, "pause-event", {
        type: "session_state", state: "pausing",
        requestId: backendPause.messageId, sendId: "send1",
      }, [desktop, mobile]).priority,
      gateway.publishAuthoritativeEvent(desktop, "edit-event", {
        type: "draft_edited", requestId: backendEdit.messageId,
        draftId: "draft1", text: "v2",
      }, [desktop, mobile]).priority,
      gateway.publishAuthoritativeEvent(desktop, "stop-event", {
        type: "session_state", state: "finalized",
        requestId: backendStop.messageId, sendId: "send1",
      }, [desktop, mobile]).priority,
    ]
    assert.deepEqual(priorities, ["P2", "P1", "P0"])
    assert.deepEqual((await pump(gateway, "backend_to_gateway")).map(x => x.claim.priority),
      ["P0", "P1", "P2"])
    assert.deepEqual((await pump(gateway, "gateway_to_app")).map(x => x.claim.priority),
      ["P0", "P0", "P1", "P1", "P2", "P2"])
    assert.deepEqual(events.map(value => value.event.type === "session_state"
      ? value.event.state : value.event.type),
    ["finalized", "finalized", "draft_edited", "draft_edited", "pausing", "pausing"])
    assert.equal(gateway.incomingCursor(ranked(desktop, "stop"), "gateway_to_app"), "1")
    assert.equal(gateway.incomingCursor(ranked(mobile, "stop"), "gateway_to_app"), "1")
    assert.equal(gateway.incomingCursor(ranked(desktop, "pause"), "gateway_to_app"), "1")
    assert.equal(gateway.incomingCursor(ranked(mobile, "pause"), "gateway_to_app"), "1")
    assert.equal(gateway.stats().queued, 0)
  })

await scenario("PRI-005: a later ready event cannot skip an earlier held sequence in same backend lane",
  async ({ gateway, events }) => {
    const r = route()
    await forward(gateway, r, "pause1", pause(r))
    const req = outbound(gateway, r, "pause")[0].messageId
    const first = gateway.publishAuthoritativeEvent(r, "e1", {
      type: "session_state", state: "pausing", requestId: req, sendId: "send1",
    }, [r], { ready: false })
    const second = gateway.publishAuthoritativeEvent(r, "e2", {
      type: "session_state", state: "paused", requestId: req, sendId: "send1",
    }, [r])
    assert.equal(first.sequence, "1")
    assert.equal(second.sequence, "2")
    assert.equal(first.streamId, second.streamId)
    assert.equal(await gateway.dispatchOne("backend_to_gateway"), null)
    assert.equal(gateway.markReady(first), true)
    assert.deepEqual((await pump(gateway, "backend_to_gateway")).map(x => x.claim.sequence),
      ["1", "2"])
    assert.deepEqual((await pump(gateway, "gateway_to_app")).map(x => x.claim.sequence),
      ["1", "2"])
    assert.deepEqual(events.map(entry => entry.event.state), ["pausing", "paused"])
  })

await scenario("PRI-003: accepted Stop never invents finalized before actual correlated backend event",
  async ({ gateway, events }) => {
    const r = route()
    await forward(gateway, r, "stop1", stop(r))
    assert.equal(events.length, 0)
    assert.equal(gateway.stats().queued, 0)
    const request = outbound(gateway, r, "stop")[0].messageId
    assert.throws(() => gateway.publishAuthoritativeEvent(r, "natural", {
      type: "session_state", state: "finalized",
    }, [r]), failure("uncorrelated_event"))
    assert.throws(() => gateway.publishAuthoritativeEvent(r, "wrong-send", {
      type: "session_state", state: "finalized", requestId: request, sendId: "other",
    }, [r]), failure("backend_proof_mismatch"))
    assert.throws(() => gateway.publishAuthoritativeEvent(r, "running", {
      type: "session_state", state: "running", requestId: request, sendId: "send1",
    }, [r]), failure("backend_proof_mismatch"))
    assert.equal(gateway.replayOutgoing(ranked(r, "stop"), "backend_to_gateway", "0").events.length, 0)
    assert.equal(events.length, 0)
    const confirmed = gateway.publishAuthoritativeEvent(r, "real-stop", {
      type: "session_state", state: "finalized", requestId: request, sendId: "send1",
    }, [r])
    assert.equal(confirmed.priority, "P0")
    await dispatch(gateway, "backend_to_gateway", "P0")
    assert.equal(events.length, 0)
    await dispatch(gateway, "gateway_to_app", "P0")
    assert.equal(events[0].event.state, "finalized")
  })

await scenario("PRI-008: rejected Stop cannot emit a successful finalization", async ({ gateway }) => {
  const r = route()
  const { backend } = await forward(gateway, r, "stop-rejected", stop(r))
  assert.equal(backend.progress.settled[0].state, "rejected")
  const request = outbound(gateway, r, "stop")[0].messageId
  assert.throws(() => gateway.publishAuthoritativeEvent(r, "forged-final", {
    type: "session_state", state: "finalized", requestId: request, sendId: "send1",
  }, [r]), failure("missing_backend_proof"))
  assert.equal(gateway.replayOutgoing(ranked(r, "stop"), "backend_to_gateway", "0").events.length, 0)
}, () => ({ async cancel() { return { accepted: false, reason: "already paused" } } }))

await scenario("Unknown method and forged route priority fail before persistent request sequence", async ({
  gateway,
}) => {
  const r = route()
  // Send is supported, but its input must still satisfy the strict text-only contract.
  assert.throws(() => gateway.submitClientCommand(r, "no-send", {
    method: "send", conversationId: r.conversationId,
  }), error => error.type === "invalid_argument" || error.type === "scope_mismatch")
  for (const method of ["queue_draft", "remove_draft"]) {
    assert.throws(() => gateway.submitClientCommand(r, "no-" + method, {
      method, conversationId: r.conversationId,
    }), error => ["invalid_argument", "scope_mismatch"].includes(error.type))
  }
  assert.throws(() => gateway.submitClientCommand(r, "no-confirm", {
    method: "confirm_draft", conversationId: r.conversationId,
  }), error => ["invalid_argument", "scope_mismatch"].includes(error.type))
  assert.throws(() => gateway.submitClientCommand(
    ranked(r, "stop"), "wrong", edit(r)), failure("scope_mismatch"))
  assert.equal(gateway.replayOutgoing(ranked(r, "stop"), "app_to_gateway", "0").events.length, 0)
  assert.equal(gateway.replayOutgoing(ranked(r, "intervention"), "app_to_gateway", "0").events.length, 0)
})

await scenario("Duplicate admission never repeats backend side effects and cannot change event audience",
  async ({ gateway, calls }) => {
    const r = route()
    const first = gateway.submitClientCommand(r, "edit1", edit(r))
    const duplicate = gateway.submitClientCommand(r, "edit1", edit(r))
    assert.deepEqual(first, duplicate)
    await pump(gateway, "app_to_gateway")
    await pump(gateway, "gateway_to_backend")
    assert.equal(calls.filter(value => value.startsWith("edit:")).length, 1)
    const backendRequest = outbound(gateway, r, "intervention")[0].messageId
    const event = { type: "draft_edited", requestId: backendRequest,
      draftId: "draft1", text: "v2" }
    gateway.publishAuthoritativeEvent(r, "event1", event, [r])
    assert.throws(() => gateway.publishAuthoritativeEvent(r, "event1",
      event, [r, route("mobile")]), failure("duplicate_identity"))
    await pump(gateway, "backend_to_gateway")
    await pump(gateway, "gateway_to_app")
    assert.equal(gateway.stats().queued, 0)
  })

await scenario("Cross-user event fan-out blocked before any client outbox mutation",
  async ({ gateway }) => {
    const r = route()
    await forward(gateway, r, "edit1", edit(r))
    const req = outbound(gateway, r, "intervention")[0].messageId
    assert.throws(() => gateway.publishAuthoritativeEvent(r, "event1", {
      type: "draft_edited", requestId: req, draftId: "draft1", text: "v2",
    }, [r, route("outsider", "user2")]), failure("scope_mismatch"))
    assert.equal(gateway.replayOutgoing(ranked(r, "intervention"),
      "backend_to_gateway", "0").events.length, 0)
    assert.equal(gateway.stats().queued, 0)
  })

await scenario("Same backend requestId across different users stays isolated in scheduler correlation",
  async ({ gateway, events }) => {
    const alice = route("desktop", "alice")
    const bob = route("desktop", "bob")
    // The underlying Gateway forwardRequestId currently hashes clientId + messageId,
    // so these two independent owners intentionally obtain an identical requestId.
    await forward(gateway, alice, "shared-id", edit(alice, "A"))
    await forward(gateway, bob, "shared-id", edit(bob, "B"))
    const aliceRequest = outbound(gateway, alice, "intervention")[0]
    const bobRequest = outbound(gateway, bob, "intervention")[0]
    assert.equal(aliceRequest.messageId, bobRequest.messageId)
    gateway.publishAuthoritativeEvent(alice, "shared-event", {
      type: "draft_edited", requestId: aliceRequest.messageId,
      draftId: "draft1", text: "A",
    }, [alice])
    gateway.publishAuthoritativeEvent(bob, "shared-event", {
      type: "draft_edited", requestId: bobRequest.messageId,
      draftId: "draft1", text: "B",
    }, [bob])
    assert.equal((await pump(gateway, "backend_to_gateway")).length, 2)
    assert.equal((await pump(gateway, "gateway_to_app")).length, 2)
    assert.deepEqual(events.map(value => value.event.text).sort(), ["A", "B"])
  })

await scenario("Stop retains reserved scheduler capacity when intervention backlog is queued",
  async ({ gateway }) => {
    for (let n = 0; n < 5; n++) {
      const r = route("desktop", "editor-" + n)
      assert.equal(gateway.submitClientCommand(r, "draft" + n, edit(r)).priority, "P1")
    }
    const urgent = route("desktop", "editor-0")
    assert.equal(gateway.submitClientCommand(urgent, "urgent-stop", stop(urgent)).priority, "P0")
    assert.equal(gateway.stats().queued, 6)
    assert.equal((await dispatch(gateway, "app_to_gateway")).claim.priority, "P0")
    assert.equal((await pump(gateway, "app_to_gateway")).length, 5)
    assert.equal((await dispatch(gateway, "gateway_to_backend")).claim.priority, "P0")
    assert.equal((await pump(gateway, "gateway_to_backend")).length, 5)
    assert.equal(gateway.stats().queued, 0)
  }, () => ({}), {
    maxQueued: 6, maxPerLane: 10, reservedControlSlots: 2,
    reservedStopSlots: 1, maxInFlight: 3,
  })

await scenario("Thrown backend failure is unresolved, never considered rejected/accepted, and not retried",
  async ({ gateway, calls }) => {
    const r = route()
    gateway.submitClientCommand(r, "edit-uncertain", edit(r, "uncertain"))
    await dispatch(gateway, "app_to_gateway", "P1")
    await assert.rejects(gateway.dispatchOne("gateway_to_backend"), /possibly committed/)
    assert.equal(gateway.stats().queued, 1)
    assert.equal(gateway.stats().inFlight, 1)
    assert.equal(gateway.incomingCursor(ranked(r, "intervention"), "gateway_to_backend"), "0")
    assert.equal(await gateway.dispatchOne("gateway_to_backend"), null)
    assert.equal(calls.filter(value => value === "edit:uncertain").length, 1)
    const req = outbound(gateway, r, "intervention")[0].messageId
    assert.equal(gateway.incomingReceipt(ranked(r, "intervention"),
      "gateway_to_backend", req).state, "processing")
  }, ({ calls }) => ({
    async editDraft(request) {
      calls.push("edit:" + request.text)
      throw new Error("connection failure after effect possibly committed")
    },
  }))

const backendFault = {
  source: "backend", operation: "pause", type: "transport_error",
  message: "RPC returned a definite error but receipt is not committed",
  data: [{ requestId: "external" }],
  causes: [{
    source: "http", operation: "post", type: "http_error",
    message: "connection closed", data: [{ errno: 1234 }], causes: [],
  }],
}
await scenario("Backend HHError identity and cause tree are forwarded unchanged on uncertain delivery",
  async ({ gateway }) => {
    const r = route()
    gateway.submitClientCommand(r, "pause1", pause(r))
    await dispatch(gateway, "app_to_gateway")
    await assert.rejects(gateway.dispatchOne("gateway_to_backend"),
      thrown => thrown === backendFault && thrown.causes[0].data[0].errno === 1234)
    assert.equal(gateway.stats().queued, 1)
    assert.equal(gateway.stats().inFlight, 1)
    assert.equal(gateway.incomingCursor(ranked(r, "pause"), "gateway_to_backend"), "0")
  }, () => ({ async pause() { throw backendFault } }))

await scenario("P3 Send enters after P0 Stop, P1 intervention and P2 Pause in both request directions",
  async ({ gateway, calls, events }) => {
    const r = route()
    assert.equal(gateway.submitClientCommand(r, "queued-send", send(r)).priority, "P3")
    assert.equal(gateway.submitClientCommand(r, "queued-pause", pause(r)).priority, "P2")
    assert.equal(gateway.submitClientCommand(r, "queued-edit", edit(r)).priority, "P1")
    assert.equal(gateway.submitClientCommand(r, "queued-stop", stop(r)).priority, "P0")
    assert.deepEqual((await pump(gateway, "app_to_gateway")).map(entry => entry.claim.priority),
      ["P0", "P1", "P2", "P3"])
    assert.deepEqual((await pump(gateway, "gateway_to_backend")).map(entry => entry.claim.priority),
      ["P0", "P1", "P2", "P3"])
    assert.deepEqual(calls.map(entry => entry.split(":")[0]), ["stop", "edit", "pause", "send"])
    assert.equal(events.length, 0, "Native Send admission never emits a finalized event")
    const outgoing = outbound(gateway, r, "start")[0]
    assert.equal(outgoing.body.input.id, "native-send-1")
    assert.notEqual(outgoing.messageId, "native-send-1")
    assert.deepEqual(JSON.parse(gateway.incomingReceipt(ranked(r, "start"),
      "gateway_to_backend", outgoing.messageId).resultJson),
    { status: "accepted", accepted: true, sendId: "native-send-1" })
    assert.throws(() => gateway.publishAuthoritativeEvent(r, "fake-finalized", {
      type: "session_state", state: "finalized", requestId: outgoing.messageId,
      sendId: "native-send-1",
    }, [r]), failure("uncorrelated_event"))
    assert.equal(gateway.replayOutgoing(ranked(r, "start"), "backend_to_gateway", "0").events.length, 0)
  }, ({ calls }) => ({
    async send(input) {
      calls.push("send:" + input.input.id)
      return { accepted: true, sendId: input.input.id }
    },
  }))

await scenario("P1 native queue/edit/remove keep FIFO while Stop P0 overtakes and Pause/Send trail", 
  async ({ gateway, calls, events }) => {
    const r = route()
    assert.equal(gateway.submitClientCommand(r, "draft-q", queueDraft(r)).priority, "P1")
    assert.equal(gateway.submitClientCommand(r, "draft-e", edit(r)).priority, "P1")
    assert.equal(gateway.submitClientCommand(r, "draft-r", removeDraft(r)).priority, "P1")
    assert.equal(gateway.submitClientCommand(r, "pause-q", pause(r)).priority, "P2")
    assert.equal(gateway.submitClientCommand(r, "send-q", send(r)).priority, "P3")
    assert.equal(gateway.submitClientCommand(r, "stop-q", stop(r)).priority, "P0")
    const expected = ["P0", "P1", "P1", "P1", "P2", "P3"]
    assert.deepEqual((await pump(gateway, "app_to_gateway")).map(value => value.claim.priority), expected)
    assert.deepEqual((await pump(gateway, "gateway_to_backend")).map(value => value.claim.priority), expected)
    assert.deepEqual(calls.map(value => value.split(":")[0]),
      ["stop", "queue", "edit", "remove", "pause", "send"])
    assert.equal(gateway.incomingCursor(ranked(r, "intervention"), "gateway_to_backend"), "3")
    assert.deepEqual(outbound(gateway, r, "intervention").map(value => value.body.method),
      ["queue_draft", "edit_draft", "remove_draft"])
    const receipts = outbound(gateway, r, "intervention").map(value =>
      JSON.parse(gateway.incomingReceipt(ranked(r, "intervention"),
        "gateway_to_backend", value.messageId).resultJson))
    assert.deepEqual(receipts[0], { status: "queued", type: "intervention",
      id: "queued-draft-1", conversationId: r.conversationId, text: "Intervene ✅" })
    assert.deepEqual(receipts[2], { status: "removed", removed: true, draftId: "queued-draft-1" })
    for (const index of [0, 2]) {
      const outgoing = outbound(gateway, r, "intervention")[index]
      assert.throws(() => gateway.publishAuthoritativeEvent(r, "fake-draft-" + index, {
        type: "session_state", state: "finalized", requestId: outgoing.messageId,
        sendId: "send1",
      }, [r]), failure("uncorrelated_event"))
    }
    assert.equal(events.length, 0)
    assert.equal(gateway.replayOutgoing(ranked(r, "intervention"),
      "backend_to_gateway", "0").events.length, 0)
  }, ({ calls }) => ({
    async queueDraft(input) {
      calls.push("queue:" + input.input.id)
      return { type: "intervention", status: "queued", ...input.input }
    },
    async removeDraft(input) { calls.push("remove:" + input.draftId); return { removed: true } },
    async send(input) { calls.push("send:" + input.input.id)
      return { accepted: true, sendId: input.input.id } },
  }))

await scenario("Missing optional queue/remove adapter fails closed without fabricated receipts/events",
  async ({ gateway, calls }) => {
    const r = route()
    gateway.submitClientCommand(r, "no-queue-port", queueDraft(r))
    await dispatch(gateway, "app_to_gateway", "P1")
    await assert.rejects(gateway.dispatchOne("gateway_to_backend"),
      error => error.type === "unsupported_operation")
    const queue = outbound(gateway, r, "intervention")[0]
    assert.equal(gateway.incomingReceipt(ranked(r, "intervention"),
      "gateway_to_backend", queue.messageId).state, "processing")
    assert.equal(await gateway.dispatchOne("gateway_to_backend"), null)
    assert.equal(calls.length, 0)
  })

let releaseNativeSend
await scenario("Stop can finish while a native Send is blocked in an independent P3 lane",
  async ({ gateway, calls }) => {
    const r = route()
    gateway.submitClientCommand(r, "slow-send", send(r))
    await dispatch(gateway, "app_to_gateway", "P3")
    const inFlight = gateway.dispatchOne("gateway_to_backend")
    for (let attempt = 0; attempt < 16 && !calls.includes("send:native-send-1"); attempt++)
      await Promise.resolve()
    assert.ok(calls.includes("send:native-send-1"))
    gateway.submitClientCommand(r, "urgent-stop", stop(r))
    await dispatch(gateway, "app_to_gateway", "P0")
    const urgent = await dispatch(gateway, "gateway_to_backend", "P0")
    assert.equal(urgent.progress.settled[0].state, "applied")
    assert.ok(calls.some(entry => entry.startsWith("stop:")))
    releaseNativeSend({ accepted: true, sendId: "native-send-1" })
    assert.equal((await inFlight).claim.priority, "P3")
    assert.equal(gateway.stats().queued, 0)
  }, ({ calls }) => ({
    send(input) {
      calls.push("send:" + input.input.id)
      return new Promise(resolve => { releaseNativeSend = resolve })
    },
  }))

await scenario("Optional BackendPort.send missing fails closed and leaves durable processing unacknowledged",
  async ({ gateway }) => {
    const r = route()
    gateway.submitClientCommand(r, "no-native-send-port", send(r))
    await dispatch(gateway, "app_to_gateway", "P3")
    await assert.rejects(gateway.dispatchOne("gateway_to_backend"),
      error => error.type === "unsupported_operation")
    const request = outbound(gateway, r, "start")[0]
    assert.equal(gateway.incomingReceipt(ranked(r, "start"),
      "gateway_to_backend", request.messageId).state, "processing")
    assert.equal(await gateway.dispatchOne("gateway_to_backend"), null)
  })

test("close releases SQLite on ambiguous native Send, preserves processing proof after reopen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-native-send-close-"))
  const dbFile = join(directory, "gateway.sqlite")
  const r = route()
  const backend = {
    async editDraft(request) { return { status: "applied", text: request.text } },
    async pause(request) { return { accepted: true, sendId: request.sendId } },
    async cancel() { return { accepted: true, sendId: "native-send-1" } },
    async send() { throw Error("native ACK disappeared") },
  }
  let attempts = 0
  const adapter = { ...backend, async send(input) {
    attempts++
    return backend.send(input)
  } }
  try {
    let transport = openGatewayTransport({ dbFile, backend: adapter })
    const gateway = openPriorityGatewayRuntime({ transport, applyClientEvent() {} })
    gateway.submitClientCommand(r, "ambiguous-native-send", send(r))
    await dispatch(gateway, "app_to_gateway", "P3")
    await assert.rejects(gateway.dispatchOne("gateway_to_backend"), /native ACK disappeared/)
    const native = outbound(gateway, r, "start")[0]
    assert.equal(gateway.incomingReceipt(ranked(r, "start"),
      "gateway_to_backend", native.messageId).state, "processing")
    assert.throws(() => gateway.close(), failure("pending_handoff"))
    assert.equal(attempts, 1)

    // Windows fails removing/reopening WAL DB files when the original SQLite
    // DatabaseSync handle stays live after close() throws.
    transport = openGatewayTransport({ dbFile, backend: adapter })
    const unresolved = await transport.receiveBackendCommand(ranked(r, "start"), native)
    assert.equal(unresolved.unresolved.state, "processing")
    assert.equal(attempts, 1)
    transport.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
