import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { canonicalJson, createSequenceSender, createSequenceReceiver, SequenceFault } from "../dist/sequence.public.js"

const digest = text => "sha256:" + createHash("sha256").update(text).digest("hex")
const hops = ["app-to-gateway", "gateway-to-backend", "backend-to-gateway", "gateway-to-app"]
const pair = hop => {
  const settings = { streamId: hop + ":conv1", streamEpoch: "epoch-1", digest }
  return { sender: createSequenceSender(settings), receiver: createSequenceReceiver(settings), settings }
}
const hasCode = code => error => error instanceof SequenceFault && error.code === code

test("canonical body has stable key order and rejects non-JSON or dangerous shapes", () => {
  assert.equal(canonicalJson({ z: [true, null, { b: 3, a: "x" }], a: 1 }),
    canonicalJson({ a: 1, z: [true, null, { a: "x", b: 3 }] }))
  for (const value of [undefined, NaN, Infinity, -Infinity, 2n, Symbol("hi"), new Date(),
    { toJSON() { return "spoof" } }, { a: undefined }, [, 1], { a: () => 1 }]) {
    assert.throws(() => canonicalJson(value), hasCode("invalid_json_body"))
  }
  const cyclic = {}; cyclic.self = cyclic
  assert.throws(() => canonicalJson(cyclic), hasCode("invalid_json_body"))
  const accessor = {}
  Object.defineProperty(accessor, "data", { enumerable: true, get() { throw Error("MUST NOT EXECUTE") } })
  assert.throws(() => canonicalJson(accessor), hasCode("invalid_json_body"))
  const arrayAccessor = [1]
  Object.defineProperty(arrayAccessor, 0, { enumerable: true, get() { throw Error("MUST NOT EXECUTE") } })
  assert.throws(() => canonicalJson(arrayAccessor), hasCode("invalid_json_body"))
  assert.throws(() => canonicalJson({ data: "x".repeat(1_100_000) }), hasCode("invalid_json_body"))
})

for (const hop of hops) {
  test(hop + ": ordered apply, ACK and end-to-end read cursor", async () => {
    const { sender, receiver } = pair(hop)
    const a = sender.publish("edit-1", { method: "edit_draft", text: "A" })
    const b = sender.publish("edit-2", { method: "edit_draft", text: "B" })
    const applied = []
    assert.equal(receiver.receive(a).status, "ready")
    assert.equal(receiver.cursor().lastAppliedSequence, "0") // receive does not imply ACK
    assert.deepEqual(await receiver.drain(packet => applied.push(packet.body.text)),
      { applied: 1, lastAppliedSequence: "1", expectedSequence: "2", buffered: 0 })
    assert.equal(sender.acknowledge("ui-1", receiver.cursor().lastAppliedSequence), "1")
    assert.equal(sender.acknowledged("ui-1"), "1")
    assert.equal(receiver.receive(b).status, "ready")
    await receiver.drain(packet => { applied.push(packet.body.text) })
    assert.deepEqual(applied, ["A", "B"])
    assert.deepEqual(sender.replay("1").events, [b])
    assert.equal(sender.replay("2").events.length, 0)
  })

  test(hop + ": lost sequence n+1, out-of-order and exact replay", async () => {
    const { sender, receiver } = pair(hop)
    const events = [1, 2, 3, 4].map(n => sender.publish("e-" + n, { n }))
    const applied = []
    receiver.receive(events[0])
    await receiver.drain(e => { applied.push(e.body.n) })
    assert.equal(receiver.receive(events[2]).status, "gap")
    assert.equal(receiver.receive(events[3]).status, "gap")
    assert.equal((await receiver.drain(() => { throw Error("Do not apply out of order") })).applied, 0)
    assert.equal(receiver.cursor().expectedSequence, "2")
    const missing = sender.replay("1")
    assert.deepEqual(missing.events, events.slice(1))
    receiver.receive(missing.events[0])
    const outcome = await receiver.drain(e => { applied.push(e.body.n) })
    assert.deepEqual(applied, [1, 2, 3, 4])
    assert.equal(outcome.lastAppliedSequence, "4")
    assert.equal(receiver.receive(missing.events[1]).status, "duplicate")
  })

  test(hop + ": identical duplicate ID/body returns previous receipt", async () => {
    const { sender, receiver } = pair(hop)
    const a = sender.publish("same-id", { b: 2, a: 1 })
    assert.deepEqual(sender.publish("same-id", { a: 1, b: 2 }), a)
    assert.equal(sender.head(), "1")
    assert.deepEqual(sender.receipt("same-id"), a)
    assert.equal(receiver.receive(a).status, "ready")
    assert.equal(receiver.receive(a).status, "duplicate")
    let runs = 0
    await receiver.drain(() => { runs++ })
    assert.equal(receiver.receive(a).status, "duplicate")
    await receiver.drain(() => { runs++ })
    assert.equal(runs, 1)
    assert.throws(() => sender.publish("same-id", { a: 9, b: 2 }), hasCode("body_mismatch"))
  })

  test(hop + ": same sequence with modified body and same identity in another sequence rejected", async () => {
    const { sender, receiver } = pair(hop)
    const a = sender.publish("msg-1", { body: "original" })
    receiver.receive(a)
    const mutated = { ...a, body: { body: "tampered" } }
    assert.throws(() => receiver.receive(mutated), hasCode("body_mismatch"))
    const forged = { ...a, body: { body: "tampered" }, bodyHash: digest(canonicalJson(mutated.body)) }
    assert.throws(() => receiver.receive(forged), hasCode("body_mismatch"))
    const next = sender.publish("msg-2", { body: "next" })
    assert.throws(() => receiver.receive({ ...next, messageId: "msg-1" }),
      hasCode("duplicate_identity"))
  })

  test(hop + ": wrong epoch/scope, invalid sequence and future cursor fail closed", async () => {
    const { sender, receiver } = pair(hop)
    const a = sender.publish("a", { ok: true })
    assert.throws(() => receiver.receive({ ...a, streamId: "another" }), hasCode("scope_mismatch"))
    assert.throws(() => receiver.receive({ ...a, streamEpoch: "epoch-2" }), hasCode("epoch_mismatch"))
    for (const seq of ["00", "01", "-1", "1.0", "18446744073709551616", ""])
      assert.throws(() => receiver.receive({ ...a, sequence: seq }), hasCode("invalid_sequence"))
    assert.throws(() => sender.replay("2"), hasCode("future_cursor"))
    assert.throws(() => sender.acknowledge("client", "2"), hasCode("future_cursor"))
    receiver.receive(a)
    await receiver.drain(() => {})
    assert.equal(sender.acknowledge("client", "1"), "1")
    assert.throws(() => sender.acknowledge("client", "0"), hasCode("cursor_regression"))
  })

  test(hop + ": callback failure leaves cursor pending; ACK is not acceptance", async () => {
    const { sender, receiver } = pair(hop)
    const a = sender.publish("edit-request", { method: "edit_draft", text: "not yet applied" })
    receiver.receive(a)
    await assert.rejects(receiver.drain(async () => { throw Error("Backend rejected edit") }), /Backend rejected/)
    assert.equal(receiver.cursor().lastAppliedSequence, "0")
    assert.equal(receiver.cursor().buffered, 1)
    let changes = 0
    const status = await receiver.drain(async () => { changes++ })
    assert.equal(status.lastAppliedSequence, "1")
    assert.equal(changes, 1)
  })

  test(hop + ": conflicting buffered body, bounded gap, retention and immutable replay", async () => {
    const { settings } = pair(hop)
    const sender = createSequenceSender({ ...settings, maxEntries: 2 })
    const receiver = createSequenceReceiver({ ...settings, maxBuffered: 1, maxHistory: 1, maxAhead: 4 })
    const originalBody = { payload: { value: "original" } }
    const a = sender.publish("a", originalBody)
    const savedA = structuredClone(a)
    originalBody.payload.value = "mutated by caller"
    a.body.payload.value = "mutated response"
    assert.equal(sender.receipt("a").body.payload.value, "original")
    const b = sender.publish("b", { n: 2 })
    const c = sender.publish("c", { n: 3 })
    assert.throws(() => sender.replay("0"), hasCode("replay_unavailable"))
    assert.deepEqual(sender.replay("1").events, [b, c])
    assert.equal(receiver.receive(c).status, "gap")
    assert.throws(() => receiver.receive(b), hasCode("buffer_full"))
    assert.throws(() => receiver.receive({ ...c, sequence: "20", messageId: "far-away" }),
      hasCode("buffer_full"))
    // The missing head must still enter even when a later packet already
    // filled the buffer. Otherwise replay 1 cannot unstick the queue.
    assert.equal(receiver.receive(savedA).status, "ready")
    const receiver2 = createSequenceReceiver({ ...settings, maxHistory: 1 })
    receiver2.receive(sender.replay("1").events[0])
    assert.equal(receiver2.cursor().expectedSequence, "1")
  })

  test(hop + ": no automatic business retry after ACK loss or disconnect", async () => {
    const { sender, receiver } = pair(hop)
    const command = sender.publish("command-1", { method: "send", text: "one execution" })
    let invoked = 0
    receiver.receive(command)
    await receiver.drain(() => { invoked++ })
    // The caller never observed the previous ACK, so it asks for a read-only receipt.
    const replayed = sender.replay("0").events[0]
    assert.deepEqual(replayed, command)
    assert.equal(receiver.receive(replayed).status, "duplicate")
    assert.deepEqual(sender.receipt("command-1"), command)
    await receiver.drain(() => { invoked++ })
    assert.equal(invoked, 1)
  })
}

test("concurrent drain rejects and does not advance before async callback commits", async () => {
  const { sender, receiver } = pair("gateway-to-app")
  receiver.receive(sender.publish("1", { n: 1 }))
  let release
  const first = receiver.drain(() => new Promise(done => { release = done }))
  await assert.rejects(receiver.drain(() => {}), hasCode("concurrent_drain"))
  assert.equal(receiver.cursor().lastAppliedSequence, "0")
  release()
  await first
  assert.equal(receiver.cursor().lastAppliedSequence, "1")
})

test("invalid publish digest cannot consume a sequence number", () => {
  let bad = true
  const sender = createSequenceSender({ streamId: "s", streamEpoch: "e",
    digest: body => bad ? "invalid" : digest(body) })
  assert.throws(() => sender.publish("id", { a: 1 }), hasCode("invalid_argument"))
  assert.equal(sender.head(), "0")
  bad = false
  assert.equal(sender.publish("id", { a: 1 }).sequence, "1")
})
