import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { createSequenceReceiver, createSequenceSender } from "../dist/sequence.public.js"

const digest = s => "sha256:" + createHash("sha256").update(s).digest("hex")
const HOPS = ["app-gateway", "gateway-backend", "backend-gateway", "gateway-app"]
const COUNT = 2000

for (const hop of HOPS) {
  test("stress " + hop + ": 2000 commands/events, dropped/reordered/duplicated with exact recovery", async () => {
    const config = { streamId: "stress:" + hop, streamEpoch: "epoch-1", digest }
    const sender = createSequenceSender({ ...config, maxEntries: COUNT + 10 })
    const receiver = createSequenceReceiver({ ...config, maxBuffered: 64, maxAhead: 128, maxHistory: COUNT + 10 })
    const received = []
    let duplicates = 0
    let gaps = 0
    for (let begin = 0; begin < COUNT; begin += 25) {
      const packets = Array.from({ length: Math.min(25, COUNT - begin) }, (_, i) =>
        sender.publish("message-" + (begin + i + 1), {
          method: hop.includes("gateway") ? "edit_draft" : "draft_edited",
          ordinal: begin + i + 1, value: { a: [true, null, "payload", 99], z: "é" },
        }))
      // Drop every 7th packet, reverse adjacent pairs and inject duplicates.
      const shuffled = []
      for (let i = 0; i < packets.length; i += 2) {
        if (packets[i + 1]) shuffled.push(packets[i + 1])
        shuffled.push(packets[i])
      }
      for (const packet of shuffled) {
        if (Number(packet.sequence) % 7 === 0) continue
        const result = receiver.receive(packet)
        if (result.status === "gap") gaps++
        if (Number(packet.sequence) % 19 === 0) {
          const again = receiver.receive(packet)
          if (again.status === "duplicate") duplicates++
        }
        await receiver.drain(e => { received.push(e.body.ordinal) })
      }
      // Read-only replay after last consecutively applied event; no side-effect
      // command is automatically retried by the transport library.
      let after = receiver.cursor().lastAppliedSequence
      for (;;) {
        const page = sender.replay(after, 13)
        for (const packet of page.events) {
          const outcome = receiver.receive(packet)
          if (outcome.status === "duplicate") duplicates++
          await receiver.drain(e => { received.push(e.body.ordinal) })
        }
        if (!page.hasMore) break
        after = receiver.cursor().lastAppliedSequence
      }
      assert.equal(sender.acknowledge("consumer", receiver.cursor().lastAppliedSequence),
        String(begin + packets.length))
    }
    assert.deepEqual(received, Array.from({ length: COUNT }, (_, i) => i + 1))
    assert.equal(receiver.cursor().lastAppliedSequence, String(COUNT))
    assert.ok(gaps > 0)
    assert.ok(duplicates > 0)
    assert.equal(sender.acknowledged("consumer"), String(COUNT))
  })
}

test("stress: two receivers for one stream have independent ACKs and no cross-device drop", async () => {
  const config = { streamId: "one-conversation", streamEpoch: "epoch-7", digest }
  const sender = createSequenceSender(config)
  const desktop = createSequenceReceiver(config)
  const mobile = createSequenceReceiver(config)
  const all = Array.from({ length: 80 }, (_, i) => sender.publish("id-" + i, { n: i }))
  const seenDesktop = [], seenMobile = []
  for (const event of all) {
    desktop.receive(event)
    await desktop.drain(item => { seenDesktop.push(item.body.n) })
  }
  for (const event of all.slice(0, 19)) {
    mobile.receive(event)
    await mobile.drain(item => { seenMobile.push(item.body.n) })
  }
  sender.acknowledge("desktop", desktop.cursor().lastAppliedSequence)
  sender.acknowledge("mobile", mobile.cursor().lastAppliedSequence)
  assert.equal(sender.acknowledged("desktop"), "80")
  assert.equal(sender.acknowledged("mobile"), "19")
  const recovered = sender.replay(mobile.cursor().lastAppliedSequence, 80)
  assert.equal(recovered.events.length, 61)
  for (const event of recovered.events) {
    mobile.receive(event)
    await mobile.drain(item => { seenMobile.push(item.body.n) })
  }
  assert.deepEqual(seenMobile, seenDesktop)
  assert.equal(mobile.cursor().lastAppliedSequence, "80")
})
