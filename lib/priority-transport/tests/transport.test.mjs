import test from "node:test"
import assert from "node:assert/strict"
import { createPriorityTransport, PriorityTransportFault } from "../dist/transport.public.js"

const directions = ["app_to_gateway", "gateway_to_backend", "backend_to_gateway", "gateway_to_app"]
const hash = "sha256:" + "a".repeat(64)
const lane = (direction, name, ownerId = "owner") =>
  ({ direction, streamId: name, streamEpoch: "epoch1", ownerId })
const methodFor = priority => ({ P0: "cancel", P1: "queue_draft", P2: "pause", P3: "send" })[priority]
const eventFor = priority => ({ P0: "stop_finalization", P1: "draft_queue",
  P2: "pause_activity", P3: "session_start" })[priority]
const item = (scope, sequence, priority, extra = {}) => {
  const correlationId = "corr-" + scope.streamId
  const kind = scope.direction.includes("backend_to_gateway") ||
    scope.direction.includes("gateway_to_app") ? "backend_event" : "request"
  return {
    ...scope, sequence: String(sequence), messageId: scope.streamId + "-" + sequence,
    bodyHash: hash, kind,
    bodyJson: JSON.stringify(kind === "request"
      ? { method: methodFor(priority), priority: "P0" }
      : { requestId: correlationId, eventType: eventFor(priority), priority: "P0" }),
    ...(kind === "backend_event" ? { correlationId } : {}), ...extra,
  }
}
const create = (options = {}) => createPriorityTransport(options)
function register(scheduler, scope, priority) {
  scheduler.registerLane(scope)
  if (scope.direction === "backend_to_gateway" || scope.direction === "gateway_to_app")
    scheduler.registerCorrelation({
      correlationId: "corr-" + scope.streamId, ownerId: scope.ownerId, method: methodFor(priority),
    })
}
const expect = type => error => error instanceof PriorityTransportFault && error.type === type
function load(scheduler, scope, priority, n = 1, extra = {}) {
  const envelope = item(scope, n, priority, extra)
  const receipt = scheduler.enqueue(envelope)
  scheduler.markReady({ ...scope, sequence: String(n) })
  return { envelope, receipt }
}

for (const direction of directions) {
  test(direction + ": P0 > P1 > P2 > P3 on independent sequenced lanes", () => {
    const scheduler = create()
    for (const priority of ["P3", "P2", "P1", "P0"]) {
      const scope = lane(direction, direction + priority)
      register(scheduler, scope, priority)
      assert.equal(load(scheduler, scope, priority).receipt.priority, priority)
    }
    for (const priority of ["P0", "P1", "P2", "P3"]) {
      const claim = scheduler.claimNext(direction)
      assert.equal(claim.priority, priority)
      assert.equal(claim.method, methodFor(priority))
      assert.equal(scheduler.settle(claim.claimId, "delivered").settledThrough, "1")
    }
    assert.equal(scheduler.claimNext(direction), null)
    assert.deepEqual(scheduler.stats(), { queued: 0, inFlight: 0, lanes: 4,
      correlations: direction.includes("gateway_to_app") || direction.includes("backend_to_gateway") ? 4 : 0 })
  })
}

for (const direction of directions) {
  test(direction + ": view_page is P3 behind Stop/Draft/Pause and never becomes Session proof", () => {
    const scheduler = create()
    const page = lane(direction, direction + "-view-page")
    const stop = lane(direction, direction + "-stop")
    const draft = lane(direction, direction + "-draft")
    const pause = lane(direction, direction + "-pause")
    const response = direction === "backend_to_gateway" || direction === "gateway_to_app"
    for (const scope of [page, stop, draft, pause]) scheduler.registerLane(scope)
    const enqueue = (scope, method, eventType) => {
      const correlationId = "correlation-" + scope.streamId
      if (response) scheduler.registerCorrelation({
        correlationId, ownerId: scope.ownerId, method,
      })
      const payload = response ? { requestId: correlationId, eventType }
        : { method }
      const record = {
        ...scope, sequence: "1", messageId: scope.streamId + "-1",
        bodyJson: JSON.stringify(payload), bodyHash: hash,
        kind: response ? "backend_event" : "request",
        ...(response ? { correlationId } : {}),
      }
      scheduler.enqueue(record)
      scheduler.markReady({ ...scope, sequence: "1" })
    }
    enqueue(page, "view_page", "view_page_receipt")
    enqueue(pause, "pause", "pause_activity")
    enqueue(draft, "queue_draft", "draft_queue")
    enqueue(stop, "cancel", "stop_finalization")
    for (const [method, priority] of [
      ["cancel", "P0"], ["queue_draft", "P1"], ["pause", "P2"], ["view_page", "P3"],
    ]) {
      const claim = scheduler.claimNext(direction)
      assert.equal(claim.method, method)
      assert.equal(claim.priority, priority)
      scheduler.settle(claim.claimId, "delivered")
    }
    assert.equal(scheduler.claimNext(direction), null)
  })
}

test("view_page correlation accepts only a real Page receipt, not a Session-start or forged Send receipt", () => {
  const scheduler = create()
  const page = lane("backend_to_gateway", "page-proof")
  scheduler.registerLane(page)
  scheduler.registerCorrelation({ correlationId: "view-proof", ownerId: page.ownerId,
    method: "view_page" })
  function envelope(method, requestId = "view-proof") {
    return {
      ...page, kind: "backend_event", correlationId: "view-proof", sequence: "1",
      messageId: "evt-1", bodyHash: hash,
      bodyJson: JSON.stringify({ requestId, eventType: method }),
    }
  }
  assert.throws(() => scheduler.enqueue(envelope("session_start")),
    expect("invalid_argument"))
  assert.throws(() => scheduler.enqueue(envelope("view_page_receipt", "forged")),
    expect("invalid_argument"))
  assert.equal(scheduler.enqueue(envelope("view_page_receipt")).priority, "P3")
  scheduler.markReady({ ...page, sequence: "1" })
  const claim = scheduler.claimNext()
  assert.equal(claim.method, "view_page")
  scheduler.settle(claim.claimId, "delivered")

  const send = lane("gateway_to_app", "send-proof")
  scheduler.registerLane(send)
  scheduler.registerCorrelation({ correlationId: "send-proof", ownerId: send.ownerId,
    method: "send" })
  assert.throws(() => scheduler.enqueue({
    ...send, kind: "backend_event", correlationId: "send-proof",
    sequence: "1", messageId: "s1", bodyHash: hash,
    bodyJson: JSON.stringify({ requestId: "send-proof", eventType: "view_page_receipt" }),
  }), expect("invalid_argument"))
})

test("No mutation of already claimed Start; later Stop uses reserved in-flight slot", () => {
  const scheduler = create({ maxInFlight: 3, reservedStopInFlight: 1 })
  const starts = ["startA", "startB"].map(name => lane("gateway_to_backend", name))
  const stop = lane("gateway_to_backend", "stop")
  for (const scope of starts) { register(scheduler, scope, "P3"); load(scheduler, scope, "P3") }
  const first = scheduler.claimNext()
  assert.equal(first.priority, "P3")
  const second = scheduler.claimNext()
  assert.equal(second.priority, "P3")
  assert.equal(scheduler.claimNext(), null)
  register(scheduler, stop, "P0")
  load(scheduler, stop, "P0")
  const urgent = scheduler.claimNext()
  assert.equal(urgent.priority, "P0")
  assert.equal(scheduler.claimNext(), null)
  assert.equal(scheduler.settle(urgent.claimId, "rejected").settledThrough, "1")
  assert.equal(scheduler.stats().inFlight, 2)
  scheduler.settle(first.claimId, "delivered")
  scheduler.settle(second.claimId, "delivered")
  assert.equal(scheduler.stats().queued, 0)
})

test("A priority cannot overtake an earlier sequence on the same lane", () => {
  const scheduler = create()
  const scope = lane("app_to_gateway", "same")
  register(scheduler, scope, "P3")
  load(scheduler, scope, "P3", 1)
  load(scheduler, scope, "P0", 2)
  assert.equal(scheduler.claimNext().method, "send")
  assert.equal(scheduler.claimNext(), null)
  scheduler.settle("claim-1", "delivered")
  assert.equal(scheduler.claimNext().method, "cancel")
  scheduler.settle("claim-2", "rejected")
  assert.equal(scheduler.cursor(scope).settledThrough, "2")
  assert.equal(scheduler.cursor(scope).nextExpected, "3")
})

test("Missing sequence, duplicate ID, conflicting packet and stale receipt fail without gaps", () => {
  const scheduler = create({ maxRetainedPerLane: 1 })
  const scope = lane("app_to_gateway", "sequence")
  register(scheduler, scope, "P3")
  assert.throws(() => scheduler.enqueue(item(scope, 2, "P0")), expect("sequence_gap"))
  const first = load(scheduler, scope, "P3")
  assert.equal(scheduler.enqueue(first.envelope).status, "duplicate")
  assert.throws(() => scheduler.enqueue({ ...first.envelope, bodyJson: '{"method":"cancel"}' }),
    expect("body_mismatch"))
  assert.throws(() => scheduler.enqueue({ ...item(scope, 2, "P0"), messageId: first.envelope.messageId }),
    expect("duplicate_identity"))
  assert.throws(() => scheduler.enqueue({ ...item(scope, 2, "P0"), sequence: "02" }),
    expect("invalid_sequence"))
  scheduler.settle(scheduler.claimNext().claimId, "delivered")
  assert.equal(load(scheduler, scope, "P0", 2).receipt.sequence, "2")
  scheduler.settle(scheduler.claimNext().claimId, "delivered")
  assert.throws(() => scheduler.enqueue(first.envelope), expect("receipt_unavailable"))
  assert.equal(scheduler.cursor(scope).settledThrough, "2")
})

test("Ready, cross-lane causal barrier, owner binding and duplicate readiness", () => {
  const scheduler = create()
  const begin = lane("gateway_to_backend", "begin", "owner-x")
  const stop = lane("gateway_to_backend", "stop", "owner-x")
  const otherOwner = lane("gateway_to_backend", "other", "owner-y")
  for (const scope of [begin, stop, otherOwner]) register(scheduler, scope, "P3")
  const prerequisite = item(begin, 1, "P3")
  scheduler.enqueue(prerequisite)
  assert.equal(scheduler.claimNext(), null)
  const dependent = {
    ...item(stop, 1, "P0"), dependsOn: [{ ...begin, sequence: "1" }],
  }
  scheduler.enqueue(dependent)
  scheduler.markReady({ ...stop, sequence: "1" })
  assert.equal(scheduler.claimNext(), null)
  scheduler.markReady({ ...begin, sequence: "1" })
  assert.equal(scheduler.markReady({ ...begin, sequence: "1" }), true)
  assert.equal(scheduler.claimNext().priority, "P3")
  scheduler.settle("claim-1", "delivered")
  assert.equal(scheduler.claimNext().priority, "P0")
  scheduler.settle("claim-2", "delivered")
  assert.throws(() => scheduler.enqueue(item(begin, 2, "P3", { ownerId: "owner-y" })),
    expect("owner_mismatch"))
  assert.throws(() => scheduler.enqueue({
    ...item(otherOwner, 1, "P3"),
    dependsOn: [{ ...begin, sequence: "1" }],
  }), expect("owner_mismatch"))
})

test("Backend-to-app Stop event cannot cross the causal outgoing Stop handoff", () => {
  const scheduler = create()
  const upstream = lane("gateway_to_backend", "control-request", "same-session-owner")
  const downstream = lane("gateway_to_app", "control-result", "same-session-owner")
  register(scheduler, upstream, "P0")
  register(scheduler, downstream, "P0")
  const prerequisite = { ...upstream, sequence: "1" }
  load(scheduler, downstream, "P0", 1, { dependsOn: [prerequisite] })
  assert.equal(scheduler.claimNext(), null)
  load(scheduler, upstream, "P0")
  assert.equal(scheduler.claimNext().direction, "gateway_to_backend")
  assert.equal(scheduler.claimNext(), null)
  scheduler.settle("claim-1", "delivered")
  const confirmation = scheduler.claimNext()
  assert.equal(confirmation.direction, "gateway_to_app")
  assert.equal(confirmation.priority, "P0")
  scheduler.settle(confirmation.claimId, "delivered")
})

test("Cross-lane dependency cycle rejected without consuming sequence", () => {
  const scheduler = create()
  const a = lane("app_to_gateway", "causal-A")
  const b = lane("app_to_gateway", "causal-B")
  for (const scope of [a, b]) register(scheduler, scope, "P3")
  scheduler.enqueue({ ...item(a, 1, "P3"), dependsOn: [{ ...b, sequence: "1" }] })
  assert.throws(() => scheduler.enqueue({
    ...item(b, 1, "P0"), dependsOn: [{ ...a, sequence: "1" }],
  }), expect("causal_cycle"))
  assert.equal(scheduler.cursor(b).nextExpected, "1")
  load(scheduler, b, "P0")
  scheduler.markReady({ ...a, sequence: "1" })
  assert.equal(scheduler.claimNext().priority, "P0")
  scheduler.settle("claim-1", "delivered")
  assert.equal(scheduler.claimNext().priority, "P3")
  scheduler.settle("claim-2", "delivered")
})

test("Invalid or oversized dependency vectors fail without reserving a sequence", () => {
  const scheduler = create()
  const scope = lane("app_to_gateway", "dependency-size")
  register(scheduler, scope, "P3")
  assert.throws(() => scheduler.enqueue({
    ...item(scope, 1, "P3"), dependsOn: { direction: "app_to_gateway" },
  }), expect("invalid_argument"))
  assert.throws(() => scheduler.enqueue({
    ...item(scope, 1, "P3"), dependsOn: Array.from({ length: 65 }, () => ({
      ...scope, sequence: "1",
    })),
  }), expect("invalid_argument"))
  assert.equal(scheduler.cursor(scope).nextExpected, "1")
  assert.equal(load(scheduler, scope, "P3").receipt.status, "accepted")
})

test("Returned event classification requires backend correlation and compatible event type", () => {
  const scheduler = create()
  const scope = lane("gateway_to_app", "response")
  scheduler.registerLane(scope)
  assert.throws(() => scheduler.enqueue(item(scope, 1, "P0")), expect("unknown_correlation"))
  scheduler.registerCorrelation({ correlationId: "corr-response", ownerId: "owner", method: "send" })
  assert.throws(() => scheduler.enqueue(item(scope, 1, "P0")), expect("invalid_argument"))
  assert.throws(() => scheduler.enqueue(item(scope, 1, "P3", {
    bodyJson: JSON.stringify({ requestId: "other", eventType: "session_start" }),
  })), expect("invalid_argument"))
  assert.equal(load(scheduler, scope, "P3").receipt.priority, "P3")
  assert.throws(() => scheduler.registerCorrelation({
    correlationId: "corr-response", ownerId: "wrong", method: "cancel",
  }), expect("duplicate_identity"))
  assert.throws(() => scheduler.registerLane({ ...scope, streamEpoch: "epoch2" }),
    expect("epoch_mismatch"))
  scheduler.settle(scheduler.claimNext().claimId, "delivered")
})

test("Queue reserves capacity for controls and Stop, with fail-fast overflow", () => {
  const scheduler = create({ maxQueued: 6, reservedControlSlots: 2,
    reservedStopSlots: 1, maxPerLane: 6 })
  for (let n = 0; n < 4; n++) {
    const scope = lane("gateway_to_backend", "ordinary-" + n)
    register(scheduler, scope, "P3")
    load(scheduler, scope, "P3")
  }
  const blocked = lane("gateway_to_backend", "blocked")
  register(scheduler, blocked, "P3")
  assert.throws(() => scheduler.enqueue(item(blocked, 1, "P3")), expect("queue_full"))
  assert.equal(scheduler.cursor(blocked).nextExpected, "1")
  const intervention = lane("gateway_to_backend", "draft")
  register(scheduler, intervention, "P1")
  load(scheduler, intervention, "P1")
  const pause = lane("gateway_to_backend", "pause")
  register(scheduler, pause, "P2")
  assert.throws(() => scheduler.enqueue(item(pause, 1, "P2")), expect("queue_full"))
  const stop = lane("gateway_to_backend", "urgent")
  register(scheduler, stop, "P0")
  load(scheduler, stop, "P0")
  assert.equal(scheduler.stats().queued, 6)
  assert.equal(scheduler.claimNext().priority, "P0")
  scheduler.settle("claim-1", "delivered")
  assert.equal(scheduler.claimNext().priority, "P1")
})

test("Round robin between same-priority ready lanes; no owner/epoch rebinding", () => {
  const scheduler = create()
  const a = lane("app_to_gateway", "fair-A")
  const b = lane("app_to_gateway", "fair-B")
  for (const scope of [a, b]) {
    register(scheduler, scope, "P1")
    for (let n = 1; n <= 3; n++) load(scheduler, scope, "P1", n)
  }
  const names = []
  while (scheduler.stats().queued) {
    const claim = scheduler.claimNext()
    names.push(claim.streamId)
    scheduler.settle(claim.claimId, "delivered")
  }
  assert.deepEqual(names, ["fair-A", "fair-B", "fair-A", "fair-B", "fair-A", "fair-B"])
  assert.throws(() => scheduler.registerLane({ ...a, ownerId: "hijack" }),
    expect("owner_mismatch"))
})

test("Failed or ambiguous handoff remains claimed; no implicit replay or false settlement", () => {
  const scheduler = create()
  const scope = lane("gateway_to_backend", "ambiguous")
  register(scheduler, scope, "P0")
  load(scheduler, scope, "P0")
  const claimed = scheduler.claimNext()
  assert.equal(scheduler.claimNext(), null)
  assert.equal(scheduler.cursor(scope).settledThrough, "0")
  assert.throws(() => scheduler.settle("unknown", "delivered"), expect("invalid_state"))
  assert.equal(scheduler.enqueue(item(scope, 1, "P0")).status, "duplicate")
  assert.equal(scheduler.cursor(scope).pending, 1)
  assert.equal(scheduler.settle(claimed.claimId, "rejected").settledThrough, "1")
  assert.throws(() => scheduler.settle(claimed.claimId, "delivered"), expect("invalid_state"))
})
