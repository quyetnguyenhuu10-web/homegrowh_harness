import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openSequenceJournal } from "../dist/journal.public.js"

const directions = ["app_to_gateway", "gateway_to_backend", "backend_to_gateway", "gateway_to_app"]
const COUNT = 1000

for (const direction of directions) {
  test("SQLite stress " + direction + ": 1,000 envelopes, dropped, reversed, duplicated, restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "hh-journal-stress-"))
    const source = join(directory, "sender.sqlite")
    const destination = join(directory, "receiver.sqlite")
    const lane = { direction, streamId: "user1:conversation1", streamEpoch: "epoch-1" }
    let sender = openSequenceJournal(source)
    let receiver = openSequenceJournal(destination, { maxAhead: 100, maxStaged: 64 })
    const handled = []
    let duplicateCount = 0, gapCount = 0

    function consume() {
      for (;;) {
        const next = receiver.claimNextIncoming(lane)
        if (!next) return
        assert.equal(next.status, "claimed")
        const n = JSON.parse(next.receipt.bodyJson).number
        handled.push(n)
        const result = receiver.settleIncoming(lane, next.receipt.sequence, "applied",
          '{"backend_ack":true}')
        assert.equal(result.state, "applied")
      }
    }

    try {
      for (let begin = 0; begin < COUNT; begin += 20) {
        const packets = Array.from({ length: Math.min(20, COUNT - begin) }, (_, index) => {
          const n = begin + index + 1
          return sender.appendOutgoing(lane, "id-" + n,
            JSON.stringify({ method: "edit_draft", number: n, text: "text-" + n }))
        })
        const shuffled = []
        for (let index = 0; index < packets.length; index += 2) {
          if (packets[index + 1]) shuffled.push(packets[index + 1])
          shuffled.push(packets[index])
        }
        for (const envelope of shuffled) {
          const n = Number(envelope.sequence)
          if (n % 7 === 0) continue
          const reply = receiver.stageIncoming(lane, envelope)
          if (reply.status === "gap") gapCount++
          if (n % 11 === 0) {
            assert.equal(receiver.stageIncoming(lane, envelope).status, "duplicate")
            duplicateCount++
          }
          consume()
        }
        // The receiver requests read-only replay from its persisted cursor.
        // The sender does not automatically repeat any business operation.
        let after = receiver.incomingCursor(lane)
        for (;;) {
          const page = sender.replayOutgoing(lane, after, 9)
          for (const envelope of page.events) {
            const stage = receiver.stageIncoming(lane, envelope)
            if (stage.status === "duplicate") duplicateCount++
            consume()
          }
          if (!page.hasMore) break
          after = receiver.incomingCursor(lane)
        }
        const cursor = receiver.incomingCursor(lane)
        assert.equal(cursor, String(begin + packets.length))
        sender.ackOutgoing(lane, "consumer-A", cursor)
        if (begin === 480) {
          sender.close()
          receiver.close()
          sender = openSequenceJournal(source)
          receiver = openSequenceJournal(destination, { maxAhead: 100, maxStaged: 64 })
          assert.equal(receiver.incomingCursor(lane), "500")
          assert.equal(sender.outgoingAck(lane, "consumer-A"), "500")
        }
      }
      assert.deepEqual(handled, Array.from({ length: COUNT }, (_, index) => index + 1))
      assert.equal(receiver.incomingCursor(lane), String(COUNT))
      assert.equal(sender.outgoingHead(lane), String(COUNT))
      assert.equal(sender.outgoingAck(lane, "consumer-A"), String(COUNT))
      assert.ok(gapCount > 0)
      assert.ok(duplicateCount > 0)
      // Every receipt and exact body remains available after restart, not
      // merely a cursor whose claimed sequence contents have disappeared.
      assert.equal(sender.outgoingReceipt(lane, "id-501").sequence, "501")
      assert.equal(receiver.incomingReceipt(lane, "id-501").state, "applied")
      assert.equal(receiver.incomingReceipt(lane, "id-501").resultJson, '{"backend_ack":true}')
    } finally {
      sender.close()
      receiver.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })
}

test("SQLite stress: independent client ACKs cannot overrun one another", () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-journal-multiack-"))
  const db = openSequenceJournal(join(directory, "journal.sqlite"))
  const lane = { direction: "gateway_to_app", streamId: "user1:conv1", streamEpoch: "epoch-1" }
  try {
    for (let n = 1; n <= 250; n++)
      db.appendOutgoing(lane, "event-" + n, JSON.stringify({ n }))
    db.ackOutgoing(lane, "desktop", "250")
    db.ackOutgoing(lane, "mobile", "75")
    assert.equal(db.outgoingAck(lane, "desktop"), "250")
    assert.equal(db.outgoingAck(lane, "mobile"), "75")
    const replay = db.replayOutgoing(lane, "75", 250)
    assert.equal(replay.events.length, 175)
    assert.equal(replay.events[0].sequence, "76")
    assert.equal(replay.events.at(-1).sequence, "250")
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
