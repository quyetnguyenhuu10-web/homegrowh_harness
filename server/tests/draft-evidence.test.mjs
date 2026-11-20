import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openBackendEventRelay } from "../dist/backend_event_relay.public.js"

const EPOCH = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const BEARER = "f".repeat(48)
const USER = { userId: "owner", clientId: "desktop" }
const hash = raw => "sha256:" + createHash("sha256").update(raw, "utf8").digest("hex")
const confirmed = (conversationId, id, text = "Private prompt: 🛰️ do not leak") => ({
  type: "draft_confirmed", conversationId,
  draft: { id, conversationId, text },
})
const correlated = (conversationId, id, confirmRequestId, sendId = "native-send",
  nativeTurnId = "21") => ({
  ...confirmed(conversationId, id),
  inclusion: { confirmRequestId, sendId, nativeTurnId },
})
const lookup = (conversationId = "conv-1", draftId = "draft-1") => ({
  backendId: "backend-1", conversationId, draftId,
})
const confirmLookup = (requestId, conversationId = "conv-1", draftId = "draft-1") => ({
  ...lookup(conversationId, draftId), confirmRequestId: requestId,
})
function record(body, index) {
  const bodyJson = JSON.stringify(body)
  return { id: EPOCH + "." + index, sequence: String(index),
    messageId: randomUUID(), bodyHash: hash(bodyJson), bodyJson }
}
function proof(source, index) {
  const row = source.entries[index - 1]
  return { sourceEpoch: EPOCH, sourceId: row.id, sourceSequence: String(index),
    messageId: row.messageId, bodyHash: row.bodyHash }
}
async function fixture(bodies, execute, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hh-draft-evidence-"))
  const entries = bodies.map((body, index) => record(body, index + 1))
  const requests = []
  const service = createServer((req, res) => {
    if (req.method !== "GET" || !req.url?.startsWith("/" + BEARER + "/events-after?"))
      return res.writeHead(404).end()
    const query = new URL(req.url, "http://127.0.0.1")
    const raw = query.searchParams.get("after")
    const limit = Number(query.searchParams.get("limit"))
    requests.push({ raw, limit })
    if (raw !== "0" && !raw?.startsWith(EPOCH + "."))
      return res.writeHead(409).end()
    const after = raw === "0" ? 0 : Number(raw.slice(EPOCH.length + 1))
    if (!Number.isInteger(after) || after < 0 || after > entries.length
      || limit < 1 || limit > 512)
      return res.writeHead(409).end()
    const payload = {
      streamId: "chat-workspace", streamEpoch: EPOCH,
      headSequence: String(entries.length),
      nextSequence: String(Math.min(after + limit, entries.length) + 1),
      hasMore: after + limit < entries.length,
      events: entries.slice(after, after + limit),
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(overrides.mutate ? overrides.mutate(payload) : payload))
  })
  await new Promise((resolve, reject) => {
    service.once("error", reject)
    service.listen(0, "127.0.0.1", resolve)
  })
  const config = {
    dbFile: join(dir, "event-journal.sqlite"), streamEpoch: "trusted-gateway-epoch",
    backends: [{ backendId: "backend-1",
      apiUrl: `http://127.0.0.1:${service.address().port}/${BEARER}/api` }],
    users: [{ userId: "owner", clientIds: ["desktop", "mobile"],
      conversations: [{ conversationId: "conv-1", backendId: "backend-1" },
        { conversationId: "conv-2", backendId: "backend-1" }] }],
  }
  let relay
  try {
    relay = openBackendEventRelay(config)
    await execute({
      relay, source: { entries, requests }, config,
      reopen() {
        relay.close()
        relay = openBackendEventRelay(config)
        return relay
      },
    })
  } finally {
    relay?.close()
    service.closeAllConnections()
    await new Promise(resolve => service.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
}

test("draftEvidence returns positive-only native inclusion proof and latest exact duplicate after reopen", async () => {
  const events = [
    { type: "draft_queue", conversationId: "conv-1", drafts: [
      { type: "intervention", status: "queued", id: "draft-1", conversationId: "conv-1",
        text: "Not inclusion proof" }] },
    confirmed("conv-1", "draft-1", "Secret prompt 1"),
    confirmed("conv-2", "draft-1", "Secret prompt 2"),
    confirmed("conv-1", "draft-2", "Other draft"),
    confirmed("conv-1", "draft-1", "Secret prompt 3 (latest)"),
    { type: "send_persisted", conversationId: "conv-1", sendId: "draft-unrelated",
      throughPosition: "3" },
  ]
  await fixture(events, async ({ relay, source, reopen }) => {
    const before = relay.draftEvidence(lookup())
    assert.deepEqual(before, { state: "unknown" }, "No live Backend GET in read-only lookup")
    assert.equal(source.requests.length, 0)
    await relay.catchUp("backend-1")
    const originalPage = relay.read(USER, { conversationId: "conv-1", after: "0" })
    assert.deepEqual(relay.draftEvidence(lookup()), {
      state: "confirmed", confirmed: proof(source, 5),
    })
    assert.deepEqual(relay.draftEvidence(lookup("conv-2")), {
      state: "confirmed", confirmed: proof(source, 3),
    })
    assert.deepEqual(relay.draftEvidence(lookup("conv-1", "draft-2")), {
      state: "confirmed", confirmed: proof(source, 4),
    })
    assert.deepEqual(relay.draftEvidence(lookup("conv-2", "draft-2")), { state: "unknown" })
    assert.deepEqual(relay.draftEvidence(lookup("conv-1", "not-confirmed")), { state: "unknown" })
    const exported = JSON.stringify(relay.draftEvidence(lookup()))
    for (const secret of ["Secret prompt", "bodyJson", "text", "sendId", BEARER])
      assert.ok(!exported.includes(secret), "Draft evidence cannot expose " + secret)
    assert.equal(source.requests.length, 1)
    assert.deepEqual(relay.read(USER, { conversationId: "conv-1", after: "0" }), originalPage,
      "Evidence must not ACK, advance or mutate client delivery")
    relay = reopen()
    assert.deepEqual(relay.draftEvidence(lookup()), {
      state: "confirmed", confirmed: proof(source, 5),
    })
    assert.equal(source.requests.length, 1, "SQLite reopen proof does not fetch Backend")
    assert.deepEqual(relay.read(USER, { conversationId: "conv-1", after: "0" }), originalPage)
  })
})

test("confirmEvidence requires exact internal Backend request and Native Send/turn proof; HTTP ACK is insufficient", async () => {
  const nativeId = "request:" + "a".repeat(64)
  const entries = [
    { type: "draft_queue", conversationId: "conv-1", drafts: [{
      type: "intervention", id: "draft-1", conversationId: "conv-1",
      text: "Not Native inclusion", status: "submitting",
    }] },
    confirmed("conv-1", "draft-1", "Legacy uncorrelated confirmation"),
    correlated("conv-1", "draft-1", "other-backend-request"),
    correlated("conv-2", "draft-1", nativeId),
    correlated("conv-1", "draft-2", nativeId),
    { ...confirmed("conv-1", "draft-1"),
      inclusion: { confirmRequestId: nativeId, sendId: "native-send", nativeTurnId: "20",
        clientId: "forged" } },
    correlated("conv-1", "draft-1", nativeId, "real-native-send-1", "37"),
  ]
  await fixture(entries, async ({ relay, source, reopen }) => {
    assert.deepEqual(relay.confirmEvidence(confirmLookup(nativeId)), { state: "unknown" })
    assert.equal(source.requests.length, 0)
    await relay.catchUp("backend-1")
    assert.deepEqual(relay.confirmEvidence(confirmLookup(nativeId)), {
      state: "confirmed", confirmed: { ...proof(source, 7),
        sendId: "real-native-send-1", nativeTurnId: "37" },
    })
    assert.deepEqual(relay.confirmEvidence(confirmLookup("outer-http-client-id")), {
      state: "unknown",
    })
    assert.deepEqual(relay.confirmEvidence(confirmLookup(nativeId, "conv-2")), {
      state: "confirmed", confirmed: { ...proof(source, 4),
        sendId: "native-send", nativeTurnId: "21" },
    })
    assert.deepEqual(relay.confirmEvidence(confirmLookup(nativeId, "conv-1", "missing")),
      { state: "unknown" })
    const exposed = JSON.stringify(relay.confirmEvidence(confirmLookup(nativeId)))
    assert.ok(!exposed.includes("Private prompt"))
    assert.ok(!exposed.includes("Legacy uncorrelated"))
    relay = reopen()
    assert.deepEqual(relay.confirmEvidence(confirmLookup(nativeId)), {
      state: "confirmed", confirmed: { ...proof(source, 7),
        sendId: "real-native-send-1", nativeTurnId: "37" },
    })
    assert.equal(source.requests.length, 1, "Read-only confirmation lookup does not GET upstream")
  })
})

test("confirmEvidence checks 530 native source events and rejects mismatched/tampered proof", async () => {
  const nativeId = "request:" + "b".repeat(64)
  const entries = Array.from({ length: 530 }, (_, index) => ({
    type: "status", conversationId: index % 2 ? "conv-2" : "conv-1",
    text: "test:" + index,
  }))
  entries[28] = correlated("conv-1", "draft-far", nativeId, "old-send", "1")
  entries[500] = correlated("conv-1", "draft-far", "wrong-correlation", "wrong", "2")
  entries[519] = correlated("conv-1", "draft-far", nativeId, "latest-send", "11")
  const query = confirmLookup(nativeId, "conv-1", "draft-far")
  await fixture(entries, async ({ relay, source, config }) => {
    assert.equal((await relay.catchUp("backend-1")).pages, 2)
    assert.deepEqual(relay.confirmEvidence(query), {
      state: "confirmed", confirmed: { ...proof(source, 520),
        sendId: "latest-send", nativeTurnId: "11" },
    })
    const db = new DatabaseSync(config.dbFile)
    try {
      db.prepare("UPDATE source_event SET body_hash=? WHERE backend_id=? AND seq=?")
        .run("sha256:" + "0".repeat(64), "backend-1", String(520).padStart(20, "0"))
    } finally { db.close() }
    assert.throws(() => relay.confirmEvidence(query),
      issue => issue.type === "integrity_error")
    assert.equal(source.requests.length, 2)
  })
})

test("draftEvidence scans 520+ contiguous verified source events, latest proof wins after page 512", async () => {
  const entries = Array.from({ length: 530 }, (_, index) => ({
    type: "timeline_delta", conversationId: index % 2 ? "conv-2" : "conv-1", ordinal: index,
  }))
  entries[4] = confirmed("conv-1", "draft-far", "first early proof")
  entries[502] = confirmed("conv-1", "draft-far", "middle proof")
  entries[510] = confirmed("conv-2", "draft-far", "different owner conversation")
  entries[515] = { type: "draft_queue", conversationId: "conv-1",
    drafts: [{ id: "draft-far", conversationId: "conv-1", text: "queued" }] }
  entries[517] = confirmed("conv-1", "draft-far", "latest after 512")
  entries[529] = confirmed("conv-1", "other", "latest but not same draft")
  await fixture(entries, async ({ relay, source, reopen }) => {
    assert.equal((await relay.catchUp("backend-1")).pages, 2)
    assert.deepEqual(source.requests.map(value => value.limit), [512, 512])
    const query = lookup("conv-1", "draft-far")
    assert.deepEqual(relay.draftEvidence(query), {
      state: "confirmed", confirmed: proof(source, 518),
    })
    assert.deepEqual(relay.draftEvidence(lookup("conv-2", "draft-far")), {
      state: "confirmed", confirmed: proof(source, 511),
    })
    assert.equal(source.requests.length, 2)
    relay = reopen()
    assert.deepEqual(relay.draftEvidence(query).confirmed, proof(source, 518))
    assert.equal(source.requests.length, 2)
  })
})

test("draftEvidence rejects forged backend conversation, principal and malformed Draft IDs", async () => {
  await fixture([confirmed("conv-1", "draft-1")], async ({ relay, source }) => {
    await relay.catchUp("backend-1")
    for (const request of [
      { ...lookup(), backendId: "not-configured" },
      { ...lookup(), conversationId: "not-owned" },
    ]) assert.throws(() => relay.draftEvidence(request), issue => issue.type === "permission_denied")
    for (const request of [
      null, [], {}, { ...lookup(), draftId: "" }, { ...lookup(), draftId: "\0" },
      { ...lookup(), draftId: "🚀".repeat(65) }, { ...lookup(), draftId: "\ud800" },
      { ...lookup(), draftId: "\udc00" }, { ...lookup(), draftId: "a".repeat(257) },
      { ...lookup(), clientId: "mobile" }, { ...lookup(), userId: "other-user" },
      { ...lookup(), viewId: "forged" }, { ...lookup(), sendId: "invented" },
      { ...lookup(), priority: "P0" }, { ...lookup(), requestId: "caller-request" },
      { ...lookup(), draftId: 12 },
    ]) assert.throws(() => relay.draftEvidence(request), issue => issue.type === "invalid_argument")
    assert.equal(source.requests.length, 1)
    assert.equal(relay.draftEvidence(lookup()).state, "confirmed")
  })
})

test("draftEvidence rejects queue snapshots, wrong nested owners, malformed and view/global source bodies", async () => {
  const entries = [
    { type: "draft_queue", conversationId: "conv-1", drafts: [{ id: "target", conversationId: "conv-1",
      text: "only queue", status: "queued" }] },
    { type: "draft_confirmed", conversationId: "conv-1" },
    { type: "draft_confirmed", conversationId: "conv-1", draft: null },
    { type: "draft_confirmed", conversationId: "conv-1",
      draft: { id: "target", conversationId: "conv-2", text: "wrong nested scope" } },
    { type: "draft_confirmed", conversationId: "conv-2",
      draft: { id: "target", conversationId: "conv-1", text: "wrong root scope" } },
    { ...confirmed("conv-1", "target"), sendId: "invented" },
    { ...confirmed("conv-1", "target"), requestId: "http-ack" },
    { ...confirmed("conv-1", "target"), draft: {
      ...confirmed("conv-1", "target").draft, status: "queued" } },
    { ...confirmed("conv-1", "target"), draft: {
      id: "target", conversationId: "conv-1", text: " " } },
    { ...confirmed("conv-1", "target"), draft: {
      id: "target", conversationId: "conv-1", text: "\0" } },
    { ...confirmed("conv-1", "target"), draft: {
      id: "target", conversationId: "conv-1", text: "\ud800" } },
    { ...confirmed("conv-1", "target"), draft: {
      id: "target", conversationId: "conv-1", text: "a".repeat(65537) } },
    { ...confirmed("conv-1", "target"), viewId: "private-client" },
    { type: "global_status", draft: { id: "target", conversationId: "conv-1",
      text: "not canonical" } },
    { type: "draft_queue", conversationId: "conv-1", draft: {
      id: "target", conversationId: "conv-1", text: "not native confirmation" } },
  ]
  await fixture(entries, async ({ relay, source, reopen }) => {
    await relay.catchUp("backend-1")
    assert.deepEqual(relay.draftEvidence(lookup("conv-1", "target")), { state: "unknown" })
    assert.equal(source.requests.length, 1)
    relay = reopen()
    assert.deepEqual(relay.draftEvidence(lookup("conv-1", "target")), { state: "unknown" })
  })
})

test("draftEvidence validates persisted SHA256, sourceId, epoch, sequence and no gaps; never invents proof", async () => {
  await fixture([confirmed("conv-1", "draft-1"),
    { type: "timeline_delta", conversationId: "conv-1", value: "middle" },
    confirmed("conv-1", "draft-1", "latest")], async ({ relay, source, config }) => {
    await relay.catchUp("backend-1")
    const correct = { state: "confirmed", confirmed: proof(source, 3) }
    assert.deepEqual(relay.draftEvidence(lookup()), correct)
    const db = new DatabaseSync(config.dbFile)
    try {
      const changes = [
        { sql: "UPDATE source_event SET body_hash=? WHERE backend_id=? AND seq=?",
          params: ["sha256:" + "0".repeat(64), "backend-1", "00000000000000000003"] },
        { sql: "UPDATE source_event SET source_id=? WHERE backend_id=? AND seq=?",
          params: [EPOCH + ".1", "backend-1", "00000000000000000003"] },
        { sql: "UPDATE source_event SET seq=? WHERE backend_id=? AND seq=?",
          params: ["00000000000000000004", "backend-1", "00000000000000000003"] },
        { sql: "UPDATE source_state SET stream_epoch=? WHERE backend_id=?",
          params: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "backend-1"] },
        { sql: "UPDATE source_state SET cursor=? WHERE backend_id=?",
          params: ["4", "backend-1"] },
      ]
      for (const change of changes) {
        const before = change.sql.includes("source_state")
          ? db.prepare("SELECT stream_epoch,cursor FROM source_state WHERE backend_id=?")
            .get("backend-1")
          : db.prepare("SELECT seq,source_id,body_hash FROM source_event"
            + " WHERE backend_id=? AND seq=?")
            .get("backend-1", "00000000000000000003")
        db.prepare(change.sql).run(...change.params)
        assert.throws(() => relay.draftEvidence(lookup()), issue => issue.type === "integrity_error")
        if (change.sql.includes("source_state"))
          db.prepare("UPDATE source_state SET stream_epoch=?,cursor=? WHERE backend_id=?")
            .run(before.stream_epoch, before.cursor, "backend-1")
        else db.prepare("UPDATE source_event SET seq=?,source_id=?,body_hash=?"
          + " WHERE backend_id=? AND seq=?")
          .run(before.seq, before.source_id, before.body_hash, "backend-1",
            change.sql.includes("SET seq") ? "00000000000000000004" : "00000000000000000003")
        assert.deepEqual(relay.draftEvidence(lookup()), correct)
      }
      db.prepare("DELETE FROM source_event WHERE backend_id=? AND seq=?")
        .run("backend-1", "00000000000000000002")
      assert.throws(() => relay.draftEvidence(lookup()), issue => issue.type === "integrity_error",
        "Missing old source sequence cannot be accepted as complete evidence history")
      assert.equal(source.requests.length, 1)
    } finally { db.close() }
  })
})

test("backend tampered source before journal commit is never available as positive Draft evidence", async () => {
  await fixture([confirmed("conv-1", "draft-1")], async ({ relay, source }) => {
    await assert.rejects(relay.catchUp("backend-1"), issue => issue.type === "integrity_error")
    assert.deepEqual(relay.draftEvidence(lookup()), { state: "unknown" })
    assert.equal(source.requests.length, 1)
  }, { mutate(page) { page.events[0].bodyHash = "sha256:" + "0".repeat(64); return page } })
})

test("sensitive native Draft event fails closed at journal ingress and cannot be used as proof", async () => {
  await fixture([{ ...confirmed("conv-1", "draft-1"), secret: "private-secret" }],
    async ({ relay }) => {
      await assert.rejects(relay.catchUp("backend-1"), issue => issue.type === "sensitive_event")
      assert.deepEqual(relay.draftEvidence(lookup()), { state: "unknown" })
    })
})
