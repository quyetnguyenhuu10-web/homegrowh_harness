import test from "node:test"
import assert from "node:assert/strict"
import { createPriorityTransport } from "../dist/transport.public.js"

test("Stress: 5120 messages across all four directions, priorities and independent lanes", () => {
  const directions = [
    "app_to_gateway", "gateway_to_backend", "backend_to_gateway", "gateway_to_app",
  ]
  const methods = ["cancel", "queue_draft", "pause", "send"]
  const priorities = ["P0", "P1", "P2", "P3"]
  const eventTypes = ["stop_activity", "draft_queue", "pause_activity", "session_start"]
  const scheduler = createPriorityTransport({
    maxQueued: 6000, maxPerLane: 400, maxInFlight: 8, maxRetainedPerLane: 400,
  })
  const scopes = []
  const counts = new Map()
  const hash = "sha256:" + "b".repeat(64)
  for (const direction of directions) {
    for (let p = 0; p < priorities.length; p++) {
      const name = direction + "-" + priorities[p]
      const scope = { direction, streamId: name, streamEpoch: "epoch", ownerId: "owner-" + name }
      const response = direction === "backend_to_gateway" || direction === "gateway_to_app"
      scheduler.registerLane(scope)
      if (response)
        scheduler.registerCorrelation({
          correlationId: name + "-request", ownerId: scope.ownerId, method: methods[p],
        })
      scopes.push({ ...scope, priority: priorities[p], response, method: methods[p],
        eventType: eventTypes[p] })
      counts.set(name, 0)
    }
  }
  // Deterministic interleaving, not ordered by priority: all 5120 are ready together.
  for (let n = 1; n <= 320; n++) {
    for (let i = 15; i >= 0; i--) {
      const scope = scopes[(i + n * 7) % 16]
      const payload = scope.response
        ? { requestId: scope.streamId + "-request", eventType: scope.eventType }
        : { method: scope.method }
      const item = {
        ...scope, sequence: String(n), messageId: scope.streamId + "-" + n,
        kind: scope.response ? "backend_event" : "request",
        ...(scope.response ? { correlationId: scope.streamId + "-request" } : {}),
        bodyJson: JSON.stringify(payload), bodyHash: hash,
      }
      assert.equal(scheduler.enqueue(item).status, "accepted")
      if ((n + i) % 3 !== 0)
        scheduler.markReady({ ...scope, sequence: String(n) })
    }
  }
  assert.equal(scheduler.stats().queued, 5120)
  // Mark remaining heads ready, including the 1/3 that arrived before auth readiness.
  for (const scope of scopes)
    for (let n = 1; n <= 320; n++)
      scheduler.markReady({ ...scope, sequence: String(n) })
  let latestPriority = -1
  let processed = 0
  for (;;) {
    const claim = scheduler.claimNext()
    if (!claim) break
    const priority = priorities.indexOf(claim.priority)
    assert.ok(priority >= latestPriority, "no low priority before ready higher priority")
    latestPriority = priority
    assert.equal(Number(claim.sequence), counts.get(claim.streamId) + 1)
    assert.equal(claim.ownerId, "owner-" + claim.streamId)
    scheduler.settle(claim.claimId, processed % 5 === 0 ? "rejected" : "delivered")
    counts.set(claim.streamId, counts.get(claim.streamId) + 1)
    processed++
  }
  assert.equal(processed, 5120)
  assert.equal(scheduler.stats().queued, 0)
  assert.equal(scheduler.stats().inFlight, 0)
  for (const scope of scopes) {
    assert.equal(counts.get(scope.streamId), 320)
    assert.equal(scheduler.cursor(scope).settledThrough, "320")
  }
})
