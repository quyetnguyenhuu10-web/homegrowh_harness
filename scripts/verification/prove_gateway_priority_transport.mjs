/**
 * Executable composition proof for V1 transport priorities across FOUR hops.
 * Run after building the two independent components:
 *   npm --prefix lib/priority-transport run build
 *   npm --prefix package/harness-gateway run build
 *   node --test scripts/verification/prove_gateway_priority_transport.mjs
 *
 * This uses a simulated, explicitly authoritative backend port. It is not an
 * HTTP Gateway, native Session integration, authentication or actual SSE test.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createPriorityTransport } from "../../lib/priority-transport/dist/transport.public.js"
import { openGatewayTransport } from "../../package/harness-gateway/dist/gateway.public.js"

const directions = [
  "app_to_gateway", "gateway_to_backend", "backend_to_gateway", "gateway_to_app",
]
const priorityCases = [
  { method: "cancel", priority: "P0", eventType: "stop_finalization" },
  { method: "edit_draft", priority: "P1", eventType: "draft_queue" },
  { method: "pause", priority: "P2", eventType: "pause_activity" },
  { method: "send", priority: "P3", eventType: "session_start" },
]
const digest = raw => "sha256:" + createHash("sha256").update(raw).digest("hex")
const route = (clientId = "desktop") =>
  ({ userId: "user-1", conversationId: "conv-1", backendId: "backend-1",
    clientId, streamEpoch: "epoch-1" })

function enqueueTransport(priority, direction, cfg, ordinal) {
  const suffix = cfg.priority.toLowerCase()
  const scope = { direction, streamId: "test-" + suffix, streamEpoch: "epoch-1" }
  priority.registerLane({ ...scope, ownerId: "user-1" })
  const event = direction === "backend_to_gateway" || direction === "gateway_to_app"
  const correlationId = "request-" + suffix
  if (event)
    priority.registerCorrelation({ correlationId, ownerId: "user-1", method: cfg.method })
  const bodyJson = event
    ? JSON.stringify({ requestId: correlationId, eventType: cfg.eventType })
    : JSON.stringify({ method: cfg.method })
  const packet = { ...scope, sequence: "1", messageId: "packet-" + ordinal,
    ownerId: "user-1", bodyJson, bodyHash: digest(bodyJson),
    ...(event ? { kind: "backend_event", correlationId } : { kind: "request" }) }
  assert.equal(priority.enqueue(packet).status, "accepted")
  priority.markReady({ ...scope, sequence: "1" })
}

for (const direction of directions) {
  test("priority " + direction + ": P0 Stop > P1 intervention > P2 Pause > P3 Start", () => {
    const transport = createPriorityTransport({ maxQueued: 16, maxInFlight: 4 })
    priorityCases.slice().reverse().forEach((item, i) =>
      enqueueTransport(transport, direction, item, i))
    const observed = []
    for (let n = 0; n < 4; n++) {
      const claim = transport.claimNext(direction)
      assert.ok(claim, "scheduler must have ready work")
      observed.push(claim.priority)
      transport.settle(claim.claimId, "delivered")
    }
    assert.deepEqual(observed, ["P0", "P1", "P2", "P3"])
  })
}

test("same-stream sequence cannot be bypassed even for Stop", () => {
  const transport = createPriorityTransport()
  const scope = { direction: "gateway_to_backend", streamId: "same-lane", streamEpoch: "epoch-1" }
  transport.registerLane({ ...scope, ownerId: "user-1" })
  for (const [i, method] of ["send", "cancel"].entries()) {
    const bodyJson = JSON.stringify({ method })
    assert.equal(transport.enqueue({ ...scope, kind: "request", ownerId: "user-1",
      sequence: String(i + 1), messageId: "message-" + i, bodyJson,
      bodyHash: digest(bodyJson) }).status, "accepted")
    transport.markReady({ ...scope, sequence: String(i + 1) })
  }
  const first = transport.claimNext("gateway_to_backend")
  assert.equal(first.method, "send", "P0 cannot jump ahead inside one stream")
  transport.settle(first.claimId, "delivered")
  const second = transport.claimNext("gateway_to_backend")
  assert.equal(second.method, "cancel")
  transport.settle(second.claimId, "delivered")
})

test("Stop can enter despite Start backlog occupying non-control slots", () => {
  const t = createPriorityTransport({ maxQueued: 6, reservedControlSlots: 2,
    reservedStopSlots: 1, maxInFlight: 3, reservedStopInFlight: 1 })
  for (let n = 0; n < 4; n++) {
    const scope = { direction: "app_to_gateway", streamId: "start-" + n, streamEpoch: "epoch-1" }
    t.registerLane({ ...scope, ownerId: "user-1" })
    const bodyJson = JSON.stringify({ method: "send" })
    t.enqueue({ ...scope, kind: "request", ownerId: "user-1",
      sequence: "1", messageId: "start-" + n, bodyJson, bodyHash: digest(bodyJson) })
    t.markReady({ ...scope, sequence: "1" })
  }
  const scope = { direction: "app_to_gateway", streamId: "stop-lane", streamEpoch: "epoch-1" }
  t.registerLane({ ...scope, ownerId: "user-1" })
  const bodyJson = JSON.stringify({ method: "cancel" })
  assert.equal(t.enqueue({ ...scope, kind: "request", ownerId: "user-1",
    sequence: "1", messageId: "stop", bodyJson, bodyHash: digest(bodyJson) }).status, "accepted")
  t.markReady({ ...scope, sequence: "1" })
  assert.equal(t.claimNext("app_to_gateway").priority, "P0")
})

test("durable gateway adapter with simulated backend: edit proof → UI; Stop ACK ≠ finalized", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-gateway-priority-proof-"))
  let uiText = "Original"
  let uiStopped = false
  let editCalls = 0
  let stopCalls = 0
  const gateway = openGatewayTransport({
    dbFile: join(directory, "gateway.sqlite"),
    backend: {
      async editDraft(request) {
        editCalls++
        return request.draftId === "rejected"
          ? { status: "rejected", reason: "Draft is no longer editable" }
          : { status: "applied", text: request.text }
      },
      async pause() { return { accepted: true } },
      async cancel() { stopCalls++; return { accepted: true } },
    },
  })
  const desktop = route("desktop")
  const mobile = route("mobile")
  const fanOut = async (eventId, event) => {
    const upstream = gateway.publishBackendEvent(desktop, eventId, event)
    await gateway.receiveBackendEvent(desktop, upstream, [desktop, mobile])
    const downstream = gateway.replayOutgoing(mobile, "gateway_to_app",
      gateway.incomingCursor(mobile, "gateway_to_app")).events
    for (const item of downstream) {
      await gateway.receiveClientEvent(mobile, item, async observed => {
        if (observed.type === "draft_edited") uiText = observed.text
        if (observed.type === "session_state" && observed.state === "finalized")
          uiStopped = true
      })
    }
  }
  try {
    const request = gateway.publishClientCommand(desktop, "client-edit-1",
      { method: "edit_draft", conversationId: "conv-1", draftId: "d1", text: "Edited" })
    await gateway.receiveClientCommand(desktop, request)
    assert.equal(uiText, "Original", "Gateway receipt alone must not edit UI")
    const forwardedEdit = gateway.replayOutgoing(desktop, "gateway_to_backend", "0").events[0]
    await gateway.receiveBackendCommand(desktop, forwardedEdit)
    assert.equal(uiText, "Original", "Backend acceptance cannot bypass authoritative event")
    await fanOut("backend-edit-1", { type: "draft_edited",
      requestId: forwardedEdit.messageId, draftId: "d1", text: "Edited" })
    assert.equal(uiText, "Edited")
    assert.equal(editCalls, 1)

    const stop = gateway.publishClientCommand(desktop, "client-stop-1",
      { method: "cancel", conversationId: "conv-1" })
    await gateway.receiveClientCommand(desktop, stop)
    const forwardedStop = gateway.replayOutgoing(desktop, "gateway_to_backend", "1").events[0]
    await gateway.receiveBackendCommand(desktop, forwardedStop)
    assert.equal(stopCalls, 1)
    assert.equal(uiStopped, false, "Stop accepted is NOT finalization")
    await fanOut("backend-stop-final", { type: "session_state", state: "finalized",
      requestId: forwardedStop.messageId, sendId: "send-1" })
    assert.equal(uiStopped, true, "Only a simulated authoritative backend event finalizes UI")
    assert.equal(gateway.incomingCursor(mobile, "gateway_to_app"), "2")
    assert.equal(gateway.incomingCursor(desktop, "gateway_to_app"), "0")
  } finally {
    gateway.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
