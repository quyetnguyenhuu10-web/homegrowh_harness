import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { test } from "node:test"
import { openSequenceJournal, JournalFault } from "../dist/journal.public.js"

const directions = ["app_to_gateway", "gateway_to_backend", "backend_to_gateway", "gateway_to_app"]
const scope = direction => ({ direction, streamId: "user1:conv1", streamEpoch: "epoch-1" })
const json = value => JSON.stringify(value)
const hash = raw => "sha256:" + createHash("sha256").update(raw).digest("hex")
const packet = (sequence, messageId, bodyJson) =>
  ({ sequence: String(sequence), messageId, bodyJson, bodyHash: hash(bodyJson) })
const code = type => cause => cause instanceof JournalFault && cause.type === type

function dbTest(title, fn) {
  test(title, async () => {
    const directory = mkdtempSync(join(tmpdir(), "hh-sequence-journal-"))
    const file = join(directory, "nested", "journal.sqlite")
    try { await fn(file) }
    finally { rmSync(directory, { recursive: true, force: true }) }
  })
}

for (const direction of directions) {
  dbTest(direction + ": journaled outbound body/sequence persists through close/reopen", file => {
    const lane = scope(direction)
    let db = openSequenceJournal(file)
    const raw = '{"method":"edit_draft","text":"đổi nội dung"}'
    const first = db.appendOutgoing(lane, "request-1", raw)
    assert.equal(first.sequence, "1")
    assert.equal(first.bodyJson, raw)
    assert.equal(first.bodyHash, hash(raw))
    assert.deepEqual(db.appendOutgoing(lane, "request-1", raw), first)
    assert.throws(() => db.appendOutgoing(lane, "request-1", '{"text":"tampered"}'),
      code("body_mismatch"))
    assert.equal(db.outgoingHead(lane), "1")
    assert.equal(db.ackOutgoing(lane, "desktop", "1"), "1")
    assert.equal(db.ackOutgoing(lane, "mobile", "0"), "0")
    db.close()
    db = openSequenceJournal(file)
    assert.equal(db.outgoingHead(lane), "1")
    assert.deepEqual(db.outgoingReceipt(lane, "request-1"), first)
    assert.deepEqual(db.replayOutgoing(lane, "0").events, [first])
    assert.equal(db.outgoingAck(lane, "desktop"), "1")
    assert.equal(db.outgoingAck(lane, "mobile"), "0")
    assert.equal(db.appendOutgoing(lane, "request-2", json({ method: "confirm_draft" })).sequence, "2")
    assert.throws(() => db.ackOutgoing(lane, "desktop", "0"), code("cursor_regression"))
    assert.throws(() => db.ackOutgoing(lane, "mobile", "3"), code("future_cursor"))
    assert.deepEqual(db.replayOutgoing(lane, "1").events.map(e => e.sequence), ["2"])
    assert.equal(db.replayOutgoing(lane, "2").events.length, 0)
    db.close()
  })

  dbTest(direction + ": incoming gap/duplicate/mismatch + exactly ordered settlement", file => {
    const lane = scope(direction)
    const db = openSequenceJournal(file)
    const one = packet(1, "first", '{"seq":1}')
    const two = packet(2, "second", '{"seq":2}')
    const three = packet(3, "third", '{"seq":3}')
    assert.equal(db.stageIncoming(lane, three).status, "gap")
    assert.equal(db.claimNextIncoming(lane), null)
    assert.equal(db.stageIncoming(lane, one).status, "ready")
    assert.equal(db.stageIncoming(lane, one).status, "duplicate")
    assert.throws(() => db.stageIncoming(lane, { ...one, bodyJson: '{"seq":9}' }),
      code("body_mismatch"))
    const forged = { ...one, bodyJson: '{"seq":9}', bodyHash: hash('{"seq":9}') }
    assert.throws(() => db.stageIncoming(lane, forged), code("body_mismatch"))
    assert.throws(() => db.stageIncoming(lane, { ...two, messageId: "first" }),
      code("duplicate_identity"))
    const claim = db.claimNextIncoming(lane)
    assert.equal(claim.status, "claimed")
    assert.equal(claim.receipt.state, "processing")
    assert.equal(db.incomingCursor(lane), "0")
    assert.equal(db.claimNextIncoming(lane).status, "unresolved")
    assert.throws(() => db.settleIncoming(lane, "3", "applied", '{"ok":true}'),
      code("invalid_state"))
    assert.equal(db.settleIncoming(lane, "1", "applied", '{"ok":true}').state, "applied")
    assert.equal(db.incomingCursor(lane), "1")
    assert.equal(db.stageIncoming(lane, two).status, "ready")
    assert.equal(db.claimNextIncoming(lane).receipt.messageId, "second")
    assert.equal(db.settleIncoming(lane, "2", "rejected",
      '{"error":"backend refused edit"}').state, "rejected")
    assert.equal(db.claimNextIncoming(lane).receipt.messageId, "third")
    assert.equal(db.settleIncoming(lane, "3", "applied", '{"ok":true}').state, "applied")
    assert.equal(db.incomingCursor(lane), "3")
    assert.deepEqual(db.incomingReceipt(lane, "second").resultJson,
      '{"error":"backend refused edit"}')
    assert.equal(db.stageIncoming(lane, one).state, "applied")
    assert.deepEqual(db.settleIncoming(lane, "3", "applied", '{"ok":true}'),
      db.incomingReceipt(lane, "third"))
    assert.throws(() => db.settleIncoming(lane, "3", "rejected", '{"ok":true}'),
      code("body_mismatch"))
    db.close()
  })

  dbTest(direction + ": processing remains unresolved after abrupt process exit", file => {
    const lane = scope(direction)
    const moduleUrl = new URL("../dist/journal.public.js", import.meta.url).href
    const script = [
      'import {openSequenceJournal} from ' + JSON.stringify(moduleUrl) + ";",
      "const lane=JSON.parse(process.argv[2]); const db=openSequenceJournal(process.argv[1]);",
      'db.stageIncoming(lane,{sequence:"1",messageId:"unresolved",bodyJson:"{\\"cmd\\":\\"send\\"}",',
      'bodyHash:"' + hash('{"cmd":"send"}') + '"});',
      'if(db.claimNextIncoming(lane).status!=="claimed")process.exit(90);',
      'process.exit(17);',
    ].join("\n")
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, file, json(lane)],
      { cwd: process.cwd(), encoding: "utf8" })
    assert.equal(child.status, 17, child.stderr)
    const db = openSequenceJournal(file)
    assert.equal(db.incomingReceipt(lane, "unresolved").state, "processing")
    assert.equal(db.claimNextIncoming(lane).status, "unresolved")
    assert.equal(db.incomingCursor(lane), "0")
    // Only after external authoritative reconciliation may the owner settle it.
    db.settleIncoming(lane, "1", "applied", '{"source":"verified-backend-receipt"}')
    assert.equal(db.incomingCursor(lane), "1")
    db.close()
  })
}

dbTest("multiple independent SQLite connections serialize send allocations and ACKs", file => {
  const a = openSequenceJournal(file)
  const b = openSequenceJournal(file)
  const lane = scope("gateway_to_backend")
  for (let i = 0; i < 80; i++) {
    const writer = i % 2 ? a : b
    assert.equal(writer.appendOutgoing(lane, "id-" + i, json({ index: i })).sequence, String(i + 1))
  }
  assert.equal(a.outgoingHead(lane), "80")
  assert.equal(b.outgoingHead(lane), "80")
  a.ackOutgoing(lane, "consumerA", "35")
  b.ackOutgoing(lane, "consumerB", "70")
  assert.equal(a.outgoingAck(lane, "consumerB"), "70")
  assert.equal(b.outgoingAck(lane, "consumerA"), "35")
  assert.deepEqual(a.replayOutgoing(lane, "79").events.map(e => e.sequence), ["80"])
  a.close()
  b.close()
})

dbTest("scopes across four directions do not share counters; epoch changes fail closed", file => {
  const db = openSequenceJournal(file)
  for (const direction of directions) {
    const lane = scope(direction)
    assert.equal(db.appendOutgoing(lane, "same-id", '{"x":1}').sequence, "1")
    assert.equal(db.stageIncoming(lane, packet(1, "same-id", '{"x":1}')).status, "ready")
  }
  const wrongEpoch = { ...scope("app_to_gateway"), streamEpoch: "epoch-2" }
  assert.throws(() => db.appendOutgoing(wrongEpoch, "a", '{"x":2}'), code("epoch_mismatch"))
  assert.throws(() => db.replayOutgoing(wrongEpoch, "0"), code("epoch_mismatch"))
  assert.throws(() => db.incomingCursor(wrongEpoch), code("epoch_mismatch"))
  assert.equal(db.outgoingHead(scope("app_to_gateway")), "1")
  db.close()
})

dbTest("invalid body/digest/sequence/bounds fail without committing bad receipts", file => {
  const db = openSequenceJournal(file, { maxAhead: 4, maxStaged: 1 })
  const lane = scope("backend_to_gateway")
  for (const invalid of ["no json", '{"unclosed":', "x".repeat(1_200_000)]) {
    assert.throws(() => db.appendOutgoing(lane, "broken", invalid), code("invalid_json"))
  }
  assert.equal(db.outgoingHead(lane), "0")
  assert.throws(() => db.stageIncoming(lane,
    { ...packet(1, "a", '{"x":1}'), bodyHash: "sha256:bad" }), code("body_mismatch"))
  assert.throws(() => db.stageIncoming(lane, packet("01", "b", "null")), code("invalid_sequence"))
  assert.throws(() => db.stageIncoming(lane, packet(20, "far", "null")), code("gap_too_large"))
  assert.equal(db.stageIncoming(lane, packet(3, "three", '{"x":3}')).status, "gap")
  assert.throws(() => db.stageIncoming(lane, packet(2, "two", '{"x":2}')),
    code("buffer_full"))
  assert.equal(db.stageIncoming(lane, packet(1, "one", '{"x":1}')).status, "ready")
  assert.equal(db.claimNextIncoming(lane).status, "claimed")
  db.settleIncoming(lane, "1", "applied", '{"ok":true}')
  assert.equal(db.stageIncoming(lane, packet(2, "two", '{"x":2}')).status, "ready")
  assert.equal(db.incomingCursor(lane), "1")
  db.close()
})


dbTest("closed journal and future cursor failures are explicit", file => {
  const db = openSequenceJournal(file)
  const lane = scope("gateway_to_app")
  assert.throws(() => db.replayOutgoing(lane, "1"), code("future_cursor"))
  assert.throws(() => db.ackOutgoing(lane, "ui", "1"), code("future_cursor"))
  db.close()
  assert.throws(() => db.outgoingHead(lane), code("closed"))
  assert.throws(() => db.appendOutgoing(lane, "id", "null"), code("closed"))
  db.close()
})

test("in-memory SQLite is rejected because this API promises durable receipts", () => {
  assert.throws(() => openSequenceJournal(":memory:"), code("invalid_argument"))
})

dbTest("three independent processes append atomically to one SQLite lane", async file => {
  const lane = scope("gateway_to_backend")
  const initial = openSequenceJournal(file)
  initial.close()
  const moduleUrl = new URL("../dist/journal.public.js", import.meta.url).href
  const childScript = [
    'import {openSequenceJournal} from ' + JSON.stringify(moduleUrl) + ";",
    'const j=openSequenceJournal(process.argv[1]);',
    'const lane=JSON.parse(process.argv[2]);',
    'for(let n=0;n<100;n++){',
    'j.appendOutgoing(lane,process.argv[3]+":"+n,JSON.stringify({worker:process.argv[3],n}));',
    '} j.close();',
  ].join("\n")
  const runChild = worker => new Promise((resolve, reject) => {
    const child = spawn(process.execPath,
      ["--input-type=module", "-e", childScript, file, json(lane), worker],
      { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", chunk => { stderr += chunk })
    child.on("error", reject)
    child.on("exit", code => code === 0 ? resolve() : reject(Error(worker + ": " + stderr)))
  })
  await Promise.all(["worker1", "worker2", "worker3"].map(runChild))
  const db = openSequenceJournal(file)
  assert.equal(db.outgoingHead(lane), "300")
  const events = db.replayOutgoing(lane, "0", 300).events
  assert.equal(events.length, 300)
  assert.deepEqual(events.map(item => Number(item.sequence)),
    Array.from({ length: 300 }, (_, index) => index + 1))
  assert.equal(new Set(events.map(item => item.messageId)).size, 300)
  assert.ok(events.every(item => hash(item.bodyJson) === item.bodyHash))
  db.close()
})
