import assert from "node:assert/strict"
import { test } from "node:test"
import { BackendOwnerFault, createBackendOwnerRegistry } from "../dist/backend_owner_registry.public.js"

const session = (userId, conversationId, sessionId, requestId = "start") =>
  ({ userId, conversationId, sessionId, requestId: requestId + "-" + sessionId })
const route = input => ({ userId: input.userId, conversationId: input.conversationId,
  sessionId: input.sessionId })
const code = name => cause => cause instanceof BackendOwnerFault && cause.type === name
const accept = (reg, identity, record) => reg.markAdmitted(identity, {
  accepted: true, backendId: record.backendId, generation: record.generation,
})
const finish = (reg, identity, record) => reg.releaseFinalized(identity, {
  backendFinalized: true, persistenceCommitted: true, generation: record.generation,
})

test("max_users counts distinct active users, not concurrent Sessions", () => {
  const reg = createBackendOwnerRegistry([{ backendId: "A", maxUsers: 2 }])
  const a = session("u1", "c1", "s1"), b = session("u1", "c2", "s2"),
    c = session("u2", "c3", "s3"), d = session("u3", "c4", "s4")
  const x = reg.reserve(a), y = reg.reserve(b), z = reg.reserve(c)
  assert.deepEqual(reg.stats().map(node => [node.activeUsers, node.activeSessions]), [[2, 3]])
  assert.equal(x.backendId, y.backendId)
  assert.throws(() => reg.reserve(d), code("capacity_exhausted"))
  accept(reg, a, x); accept(reg, b, y); accept(reg, c, z)
  finish(reg, a, x)
  assert.equal(reg.stats()[0].activeUsers, 2)
  finish(reg, b, y)
  assert.equal(reg.stats()[0].activeUsers, 1)
  assert.equal(reg.reserve(d).backendId, "A")
})

test("user not fixed forever; all active Sessions pinned until last one finalizes", () => {
  const reg = createBackendOwnerRegistry([
    { backendId: "A", maxUsers: 2 }, { backendId: "B", maxUsers: 2 },
  ])
  const a = session("same", "c1", "s1"), b = session("same", "c2", "s2")
  const first = reg.reserve(a), second = reg.reserve(b)
  assert.equal(first.backendId, "A")
  assert.equal(second.backendId, "A")
  accept(reg, a, first); accept(reg, b, second)
  assert.equal(reg.reserve(session("other", "c3", "s3")).backendId, "B")
  finish(reg, a, first)
  assert.equal(reg.routeActive(route(b)).backendId, "A")
  finish(reg, b, second)
  reg.setReadiness("A", "draining")
  assert.equal(reg.reserve(session("same", "c4", "s4")).backendId, "B")
})

test("duplicate reservation, conflict and proof validation are fail-closed", () => {
  const reg = createBackendOwnerRegistry([{ backendId: "A", maxUsers: 3 }])
  const a = session("owner", "conv", "s1", "req")
  const owner = reg.reserve(a)
  assert.deepEqual(reg.reserve(a), owner)
  assert.throws(() => reg.reserve(session("owner", "different", "s1", "req")),
    code("identity_mismatch"))
  assert.throws(() => reg.reserve({
    ...session("owner", "other", "s2"), requestId: a.requestId,
  }),
    code("request_conflict"))
  assert.throws(() => reg.reserve(session("owner", "conv", "s2")),
    code("conversation_busy"))
  assert.throws(() => reg.markAdmitted(a, {
    accepted: true, backendId: "forged", generation: owner.generation,
  }), code("invalid_state"))
  assert.throws(() => reg.routeActive(route(a)), code("invalid_state"))
  assert.equal(reg.rejectReservation(a, { definitivelyRejected: true }), true)
  assert.equal(reg.reserve(a).generation, "2")
})

test("backend death preserves owner as unresolved even after manual process readiness", () => {
  const reg = createBackendOwnerRegistry([
    { backendId: "A", maxUsers: 1 }, { backendId: "B", maxUsers: 1 },
  ])
  const a = session("u1", "c1", "s1"), record = reg.reserve(a)
  accept(reg, a, record)
  reg.setReadiness("A", "unavailable")
  assert.equal(reg.find(a).state, "unresolved")
  assert.throws(() => reg.routeActive(route(a)), code("unresolved_session"))
  reg.setReadiness("A", "ready")
  assert.throws(() => reg.routeActive(route(a)), code("unresolved_session"))
  assert.equal(reg.reserve(a).backendId, "A")
  assert.throws(() => reg.releaseFinalized(a, {
    backendFinalized: true, persistenceCommitted: false, generation: record.generation,
  }), code("invalid_state"))
  assert.equal(finish(reg, a, record), true)
  assert.equal(reg.stats()[0].activeUsers, 0)
})

test("control never selects a backend for unknown or wrong owner", () => {
  const reg = createBackendOwnerRegistry([{ backendId: "A", maxUsers: 1 }])
  const a = session("u1", "c1", "s1"), record = reg.reserve(a)
  assert.throws(() => reg.routeActive({ userId: "u1", conversationId: "c1", sessionId: "s2" }),
    code("unknown_session"))
  assert.throws(() => reg.routeActive({ userId: "u1", conversationId: "c2", sessionId: "s1" }),
    code("identity_mismatch"))
  assert.throws(() => reg.releaseFinalized(a, {
    backendFinalized: true, persistenceCommitted: true, generation: record.generation,
  }), code("invalid_state"))
  accept(reg, a, record)
  assert.throws(() => reg.rejectReservation(a, { definitivelyRejected: true }),
    code("invalid_state"))
  assert.equal(finish(reg, a, record), true)
})

test("independent maxSessions, invalid capacity and 200 admission/finalization cycles", () => {
  assert.throws(() => createBackendOwnerRegistry([{ backendId: "A", maxUsers: 0 }]),
    code("invalid_argument"))
  const capped = createBackendOwnerRegistry([
    { backendId: "A", maxUsers: 3, maxSessions: 1 },
  ])
  capped.reserve(session("u1", "c1", "s1"))
  assert.throws(() => capped.reserve(session("u1", "c2", "s2")),
    code("capacity_exhausted"))
  const reg = createBackendOwnerRegistry(Array.from({ length: 5 }, (_, index) =>
    ({ backendId: "node-" + index, maxUsers: 3, maxSessions: 4 })))
  for (let round = 0; round < 200; round++) {
    const live = []
    for (let user = 0; user < 10; user++) {
      const a = session("user-" + user, "conv-" + round + "-" + user,
        "session-" + round + "-" + user)
      const owner = reg.reserve(a)
      assert.equal(reg.reserve(a).backendId, owner.backendId)
      accept(reg, a, owner)
      live.push([a, owner])
    }
    for (const node of reg.stats()) {
      assert.ok(node.activeUsers <= node.maxUsers)
      assert.ok(node.activeSessions <= node.maxSessions)
    }
    for (const [a, owner] of live) {
      assert.equal(reg.routeActive(route(a)).backendId, owner.backendId)
      finish(reg, a, owner)
    }
    assert.equal(reg.sessions().length, 0)
  }
})
