import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openBackendEventRelay } from "../dist/backend_event_relay.public.js"
import { startBackendProcess } from "../dist/backend_process.public.js"

const TOKEN = "a".repeat(48)
const EPOCH = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const USER = { userId: "owner", clientId: "desktop" }
const MOBILE = { userId: "owner", clientId: "mobile" }
const OTHER = { userId: "other-user", clientId: "desktop" }
const hash = value => "sha256:" + createHash("sha256").update(value, "utf8").digest("hex")

function record(event, ordinal, epoch = EPOCH) {
  const bodyJson = JSON.stringify(event)
  return {
    id: epoch + "." + ordinal,
    sequence: String(ordinal),
    messageId: randomUUID(),
    bodyHash: hash(bodyJson),
    bodyJson,
  }
}

function config(dbFile, apiUrl, extras = {}) {
  return {
    dbFile, streamEpoch: "gateway-stream-v1",
    backends: [{ backendId: "backend-1", apiUrl }],
    users: [{ userId: "owner", clientIds: ["desktop", "mobile"],
      conversations: [{ conversationId: "conv-1", backendId: "backend-1" },
        { conversationId: "conv-2", backendId: "backend-1" }] }],
    ...extras,
  }
}
function fixtureBackend(initial = [], overrides = {}) {
  let entries = initial.map((body, i) => record(body, i + 1, overrides.epoch ?? EPOCH))
  let forcedStatus = 0
  let mutate = overrides.mutate ?? (value => value)
  const requests = []
  const backend = createServer((request, response) => {
    if (request.method !== "GET"
      || !request.url?.startsWith("/" + TOKEN + "/events-after?")) {
      response.writeHead(404).end()
      return
    }
    const uri = new URL(request.url, "http://127.0.0.1")
    const after = uri.searchParams.get("after")
    const limit = Number(uri.searchParams.get("limit"))
    requests.push({ method: request.method, after, limit, url: request.url })
    if (forcedStatus) {
      response.writeHead(forcedStatus).end()
      return
    }
    const epoch = overrides.epoch ?? EPOCH
    if (limit < 1 || limit > 512 || !Number.isSafeInteger(limit))
      return response.writeHead(400).end()
    if (after !== "0" && !after?.startsWith(epoch + "."))
      return response.writeHead(409).end()
    const start = after === "0" ? 0 : Number(after.slice(epoch.length + 1))
    if (!Number.isSafeInteger(start) || start > entries.length || start < 0)
      return response.writeHead(409).end()
    const events = entries.slice(start, start + limit)
    const last = start + events.length
    const value = mutate({
      streamId: "chat-workspace", streamEpoch: epoch,
      headSequence: String(entries.length), nextSequence: String(last + 1),
      hasMore: last < entries.length, events,
    }, requests.length)
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    response.end(JSON.stringify(value))
  })
  return {
    requests,
    get entries() { return entries },
    append(...events) {
      for (const event of events) entries.push(record(event, entries.length + 1,
        overrides.epoch ?? EPOCH))
    },
    replace(entriesNext) { entries = entriesNext },
    status(code) { forcedStatus = code },
    mutate(fn) { mutate = fn },
    async start() {
      await new Promise((done, reject) => {
        backend.once("error", reject)
        backend.listen(0, "127.0.0.1", done)
      })
      return {
        apiUrl: "http://127.0.0.1:" + backend.address().port + "/" + TOKEN + "/api",
        async close() {
          backend.closeAllConnections()
          await new Promise(done => backend.close(done))
        },
      }
    },
  }
}

async function withRelay(events, fn, backendOptions) {
  const dir = mkdtempSync(join(tmpdir(), "hh-backend-event-relay-"))
  const source = fixtureBackend(events, backendOptions)
  const network = await source.start()
  const opts = config(join(dir, "relay.sqlite"), network.apiUrl)
  let relay = null
  try {
    relay = openBackendEventRelay(opts)
    await fn({
      source, relay, opts, dir,
      reopen() {
        relay.close()
        relay = openBackendEventRelay(opts)
        return relay
      },
    })
  } finally {
    relay?.close()
    await network.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test("520 source events paginate 512+8 and two clients receive independent immutable cursors", async () => {
  const events = Array.from({ length: 520 }, (_, i) =>
    ({ type: "timeline_delta", conversationId: "conv-1", ordinal: i }))
  await withRelay(events, async ({ relay, source, reopen }) => {
    const first = await relay.catchUp("backend-1")
    assert.deepEqual({
      pages: first.pages, received: first.received, forwarded: first.forwarded,
      skipped: first.skipped, cursor: first.cursor,
    }, { pages: 2, received: 520, forwarded: 1040, skipped: 0, cursor: "520" })
    assert.equal(first.streamEpoch, EPOCH)
    assert.deepEqual(source.requests.map(request => [request.after, request.limit]), [
      ["0", 512], [EPOCH + ".512", 512],
    ])
    const desktopPage = relay.read(USER, { conversationId: "conv-1", after: "0", limit: 512 })
    const mobilePage = relay.read(MOBILE, { conversationId: "conv-1", after: "0", limit: 512 })
    assert.equal(desktopPage.streamEpoch, "gateway-stream-v1")
    assert.equal(desktopPage.headSequence, "520")
    assert.equal(desktopPage.hasMore, true)
    assert.deepEqual(desktopPage.events, mobilePage.events)
    assert.deepEqual(desktopPage.events.map(event => event.sequence),
      Array.from({ length: 512 }, (_, i) => String(i + 1)))
    assert.equal(desktopPage.events[0].sourceId, EPOCH + ".1")
    assert.equal(desktopPage.events[0].bodyHash, source.entries[0].bodyHash)
    const remainder = relay.read(USER, {
      conversationId: "conv-1", after: "512", limit: 64,
    })
    assert.deepEqual(remainder.events.map(event => event.sequence),
      Array.from({ length: 8 }, (_, i) => String(i + 513)))
    assert.equal(remainder.nextSequence, "521")
    assert.equal(remainder.hasMore, false)
    const firstEvent = desktopPage.events[0]
    assert.equal(relay.ack(USER, { conversationId: "conv-1",
      sequence: "1", bodyHash: firstEvent.bodyHash }), "1")
    assert.equal(relay.ack(USER, { conversationId: "conv-1",
      sequence: "1", bodyHash: firstEvent.bodyHash }), "1")
    assert.equal(relay.read(USER, { conversationId: "conv-1" }).events[0].sequence, "2")
    assert.equal(relay.read(MOBILE, { conversationId: "conv-1" }).events[0].sequence, "1")
    assert.equal(relay.read(USER, { conversationId: "conv-2" }).events.length, 0)
    relay = reopen()
    assert.equal(relay.read(USER, { conversationId: "conv-1" }).events[0].sequence, "2")
    const duplicate = await relay.catchUp("backend-1")
    assert.equal(duplicate.received, 0)
    assert.equal(duplicate.pages, 1)
    assert.equal(duplicate.cursor, "520")
    assert.equal(relay.read(MOBILE, { conversationId: "conv-1" }).headSequence, "520")
    assert.equal(source.requests.at(-1).after, EPOCH + ".520")
    assert.equal(JSON.stringify(relay.read(USER, { conversationId: "conv-1" })).includes(TOKEN),
      false)
  })
})

test("global, view-scoped, and foreign conversation events are skipped without a cursor gap", async () => {
  const events = [
    { type: "global_service_state", value: "ready" },
    { type: "snapshot", conversationId: "conv-1", viewId: "private-window", value: 1 },
    { type: "timeline_delta", conversationId: "conv-other", value: 2 },
    { type: "timeline_delta", conversationId: "conv-1", value: 3 },
    { type: "timeline_delta", conversationId: "conv-2", value: 4 },
    { type: "timeline_delta", conversationId: "conv-1",
      nested: { data: { viewId: "private" } } },
    { type: "timeline_delta", conversationId: "conv-1", value: 5 },
  ]
  await withRelay(events, async ({ relay, source }) => {
    const got = await relay.catchUp("backend-1")
    assert.equal(got.cursor, "7")
    assert.equal(got.received, 7)
    assert.equal(got.forwarded, 6)
    assert.equal(got.skipped, 4)
    assert.deepEqual(relay.read(USER, { conversationId: "conv-1" })
      .events.map(event => event.sourceSequence), ["4", "7"])
    assert.deepEqual(relay.read(USER, { conversationId: "conv-2" })
      .events.map(event => event.sourceSequence), ["5"])
    assert.deepEqual(relay.read(MOBILE, { conversationId: "conv-1" })
      .events.map(event => event.sequence), ["1", "2"])
    const next = await relay.catchUp("backend-1")
    assert.equal(next.received, 0)
    assert.equal(source.requests.at(-1).after, EPOCH + ".7")
  })
})

test("view-scoped native render reaches ONLY immutable owning device, including 512+ replay and ACK", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-view-relay-"))
  const sourceEvents = Array.from({ length: 522 }, (_, index) => ({
    type: "timeline_delta", conversationId: "conv-1", ordinal: index,
  }))
  sourceEvents[2] = { type: "render", conversationId: "conv-1",
    viewId: "view-phone", change: { type: "append", items: [
      { id: "phone-secret", type: "user", content: "Mobile-only private history" },
    ] } }
  sourceEvents[510] = { type: "render", conversationId: "conv-1",
    viewId: "view-desktop", change: { type: "clear" } }
  sourceEvents[515] = { type: "render", conversationId: "conv-1",
    viewId: "unknown-view", change: { type: "clear" } }
  sourceEvents[517] = { type: "render", conversationId: "conv-1",
    viewId: "view-phone", change: { type: "batch", mutations: [
      { type: "append", items: [{ type: "user", content: "Later private page" }] },
    ] } }
  sourceEvents[519] = { type: "render", conversationId: "conv-2",
    viewId: "view-phone", change: { type: "clear" } }
  sourceEvents[520] = { type: "timeline_delta", conversationId: "conv-1",
    nested: { payload: { viewId: "view-phone" } } }

  const backend = fixtureBackend(sourceEvents)
  const endpoint = await backend.start()
  const owners = new Map([
    ["view-phone", { backendId: "backend-1", conversationId: "conv-1", ...MOBILE }],
    ["view-desktop", { backendId: "backend-1", conversationId: "conv-1", ...USER }],
  ])
  const viewOwner = ({ backendId, conversationId, viewId }) => {
    const claim = owners.get(viewId)
    return claim && claim.backendId === backendId && claim.conversationId === conversationId
      ? { userId: claim.userId, clientId: claim.clientId } : null
  }
  const opts = config(join(dir, "relay.sqlite"), endpoint.apiUrl, { viewOwner })
  let relay = openBackendEventRelay(opts)
  try {
    const received = await relay.catchUp("backend-1")
    assert.equal(received.pages, 2)
    assert.equal(received.cursor, "522")
    const d = relay.read(USER, { conversationId: "conv-1", after: "0", limit: 512 })
    const m = relay.read(MOBILE, { conversationId: "conv-1", after: "0", limit: 512 })
    assert.ok(d.events.some(item => item.sourceSequence === "511"))
    assert.ok(!d.events.some(item => ["3", "518"].includes(item.sourceSequence)))
    assert.ok(m.events.some(item => item.sourceSequence === "3"))
    assert.ok(m.events.some(item => item.sourceSequence === "518")
      || relay.read(MOBILE, { conversationId: "conv-1", after: "512" })
        .events.some(item => item.sourceSequence === "518"))
    assert.ok(!m.events.some(item => item.sourceSequence === "511"))
    for (const scope of [USER, MOBILE]) {
      const page = relay.read(scope, { conversationId: "conv-1", after: "0", limit: 512 })
      assert.ok(!page.events.some(item => ["516", "520", "521"].includes(item.sourceSequence)))
    }
    assert.equal(relay.read(USER, { conversationId: "conv-2" }).events.length, 0)
    const first = m.events[0]
    assert.equal(relay.ack(MOBILE, { conversationId: "conv-1",
      sequence: "1", bodyHash: first.bodyHash }), "1")
    assert.equal(relay.read(USER, { conversationId: "conv-1" }).events[0].sequence, "1",
      "Mobile ACK must not acknowledge Desktop history")
    relay.close()
    relay = openBackendEventRelay(opts)
    assert.equal(relay.read(MOBILE, { conversationId: "conv-1" }).events[0].sequence, "2")
    assert.equal((await relay.catchUp("backend-1")).received, 0)
  } finally {
    relay.close()
    await endpoint.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no registry, forged nested view, invalid view target and wrong conversation never fan out", async () => {
  await withRelay([
    { type: "render", conversationId: "conv-1", viewId: "view-owner",
      change: { type: "clear" } },
    { type: "render", conversationId: "conv-1", viewId: "view-owner",
      priorityLane: "stop", change: { type: "clear" } },
    { type: "timeline_delta", conversationId: "conv-1",
      payload: { viewId: "view-owner" } },
    { type: "render", conversationId: "conv-1", change: { type: "clear" } },
    { type: "timeline_delta", conversationId: "conv-1", ordinal: 1 },
  ], async ({ relay }) => {
    const result = await relay.catchUp("backend-1")
    assert.equal(result.forwarded, 2)
    assert.deepEqual(relay.read(USER, { conversationId: "conv-1" })
      .events.map(event => event.sourceSequence), ["5"])
    assert.deepEqual(relay.read(MOBILE, { conversationId: "conv-1" })
      .events.map(event => event.sourceSequence), ["5"])
  })
})

test("ACK rejects future, missing, wrong SHA, stale, cross-client and malformed values", async () => {
  await withRelay([
    { type: "delta", conversationId: "conv-1", ordinal: 1 },
    { type: "delta", conversationId: "conv-1", ordinal: 2 },
  ], async ({ relay }) => {
    await relay.catchUp("backend-1")
    const [first, second] = relay.read(USER, { conversationId: "conv-1" }).events
    assert.throws(() => relay.ack(USER, { conversationId: "conv-1",
      sequence: "2", bodyHash: second.bodyHash }), issue => issue.type === "future_cursor")
    assert.throws(() => relay.ack(USER, { conversationId: "conv-1",
      sequence: "1", bodyHash: second.bodyHash }), issue => issue.type === "body_mismatch")
    assert.throws(() => relay.ack(USER, { conversationId: "conv-1",
      sequence: "01", bodyHash: first.bodyHash }), issue => issue.type === "invalid_sequence")
    assert.throws(() => relay.ack(USER, { conversationId: "conv-1",
      sequence: "1", bodyHash: "wrong" }), issue => issue.type === "invalid_argument")
    assert.throws(() => relay.ack(OTHER, { conversationId: "conv-1",
      sequence: "1", bodyHash: first.bodyHash }), issue => issue.type === "permission_denied")
    assert.equal(relay.ack(MOBILE, { conversationId: "conv-1",
      sequence: "1", bodyHash: first.bodyHash }), "1")
    assert.equal(relay.read(USER, { conversationId: "conv-1" }).events.length, 2)
    assert.equal(relay.ack(USER, { conversationId: "conv-1",
      sequence: "1", bodyHash: first.bodyHash }), "1")
    assert.equal(relay.ack(USER, { conversationId: "conv-1",
      sequence: "2", bodyHash: second.bodyHash }), "2")
    assert.throws(() => relay.ack(USER, { conversationId: "conv-1",
      sequence: "1", bodyHash: first.bodyHash }), issue => issue.type === "cursor_regression")
    assert.throws(() => relay.ack(USER, { conversationId: "conv-2",
      sequence: "1", bodyHash: first.bodyHash }), issue => issue.type === "body_mismatch")
    assert.throws(() => relay.read(USER, { conversationId: "conv-1", after: "1" }),
      issue => issue.type === "cursor_regression")
    assert.throws(() => relay.read(USER, { conversationId: "conv-1", after: "3" }),
      issue => issue.type === "future_cursor")
    assert.throws(() => relay.read({ userId: "owner", clientId: "not-allowed" },
      { conversationId: "conv-1" }), issue => issue.type === "permission_denied")
  })
})

test("malformed response, gap, tampered hash, inconsistent head never commit source cursor", async () => {
  const events = [
    { type: "delta", conversationId: "conv-1", value: 1 },
    { type: "delta", conversationId: "conv-1", value: 2 },
  ]
  const cases = [
    { name: "gap", change: page => ({
      ...page, events: [{ ...page.events[0], id: EPOCH + ".2", sequence: "2" },
        page.events[1]],
    }), type: "sequence_gap" },
    { name: "hash", change: page => ({
      ...page, events: [{ ...page.events[0], bodyHash: "sha256:" + "0".repeat(64) },
        page.events[1]],
    }), type: "integrity_error" },
    { name: "future", change: page => ({ ...page, headSequence: "0" }),
      type: "sequence_gap" },
    { name: "next", change: page => ({ ...page, nextSequence: "100" }),
      type: "sequence_gap" },
    { name: "foreign", change: page => ({ ...page, streamId: "foreign-tenant" }),
      type: "invalid_backend_stream" },
  ]
  for (const scenario of cases) {
    await withRelay(events, async ({ relay, source }) => {
      source.mutate(scenario.change)
      await assert.rejects(relay.catchUp("backend-1"),
        issue => issue.type === scenario.type, scenario.name)
      assert.equal(relay.read(USER, { conversationId: "conv-1" }).events.length, 0)
      assert.equal(source.requests.length, 1, "No implicit retry on invalid backend data")
      source.mutate(value => value)
      const valid = await relay.catchUp("backend-1")
      assert.equal(valid.cursor, "2")
      assert.equal(valid.forwarded, 4)
    })
  }
})

test("backend 503/409 and disconnect leave cursor unchanged, no business POST or retry", async () => {
  await withRelay([
    { type: "delta", conversationId: "conv-1", value: 1 },
  ], async ({ relay, source }) => {
    for (const status of [503, 409]) {
      source.status(status)
      await assert.rejects(relay.catchUp("backend-1"),
        issue => issue.type === (status === 409 ? "cursor_rejected" : "upstream_unavailable"))
      assert.equal(source.requests.length, status === 503 ? 1 : 2)
      assert.equal(relay.read(USER, { conversationId: "conv-1" }).events.length, 0)
    }
    source.status(0)
    const accepted = await relay.catchUp("backend-1")
    assert.equal(accepted.cursor, "1")
    assert.equal(source.requests.length, 3)
    assert.ok(source.requests.every(request => request.method === "GET"))
  })
})

test("reopen keeps upstream epoch and client ACK; replaced backend epoch is fail-closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-relay-epoch-"))
  const first = fixtureBackend([{ type: "delta", conversationId: "conv-1" }])
  const serverA = await first.start()
  const dbFile = join(dir, "relay.sqlite")
  let relay = openBackendEventRelay(config(dbFile, serverA.apiUrl))
  try {
    await relay.catchUp("backend-1")
    const event = relay.read(USER, { conversationId: "conv-1" }).events[0]
    assert.equal(relay.ack(USER, { conversationId: "conv-1",
      sequence: "1", bodyHash: event.bodyHash }), "1")
    relay.close()
    await serverA.close()
    const replaced = fixtureBackend([
      { type: "delta", conversationId: "conv-1" },
    ], { epoch: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })
    const serverB = await replaced.start()
    try {
      relay = openBackendEventRelay(config(dbFile, serverB.apiUrl))
      await assert.rejects(relay.catchUp("backend-1"),
        issue => issue.type === "cursor_rejected" || issue.type === "epoch_mismatch")
      assert.equal(relay.read(USER, { conversationId: "conv-1" }).events.length, 0)
      assert.equal(relay.read(MOBILE, { conversationId: "conv-1" }).events.length, 1)
      assert.equal(replaced.requests.length, 1)
    } finally { await serverB.close() }
  } finally {
    relay.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("config cannot reassign a durable conversation or share same backend conversation among users", async () => {
  await withRelay([{ type: "delta", conversationId: "conv-1" }],
    async ({ relay, opts }) => {
      await relay.catchUp("backend-1")
      assert.throws(() => openBackendEventRelay({ ...opts,
        users: [{ userId: "different", clientIds: ["desktop"],
          conversations: [{ conversationId: "conv-1", backendId: "backend-1" }] }],
      }), issue => issue.type === "owner_mismatch")
      assert.throws(() => openBackendEventRelay({ ...opts,
        users: [...opts.users, { userId: "different", clientIds: ["remote"],
          conversations: [{ conversationId: "conv-1", backendId: "backend-1" }] }],
      }), issue => issue.type === "tenant_collision")
    })
})

test("authorization data in event payload is blocked before commit and never forwarded", async () => {
  await withRelay([{ type: "delta", conversationId: "conv-1",
    data: { accessToken: "private-value" } }], async ({ relay }) => {
    await assert.rejects(relay.catchUp("backend-1"),
      issue => issue.type === "sensitive_event"
        && !JSON.stringify(issue).includes("private-value"))
    assert.deepEqual(relay.read(USER, { conversationId: "conv-1" }).events, [])
  })
})

test("128 events retained on backend reconnect, and repeated catchUp applies only new source IDs", async () => {
  const entries = Array.from({ length: 128 }, (_, i) =>
    ({ type: "delta", conversationId: "conv-1", value: i }))
  await withRelay(entries, async ({ relay, source, reopen }) => {
    assert.equal((await relay.catchUp("backend-1")).received, 128)
    relay = reopen()
    assert.equal((await relay.catchUp("backend-1")).received, 0)
    source.append({ type: "delta", conversationId: "conv-1", value: 128 })
    assert.equal((await relay.catchUp("backend-1")).received, 1)
    const result = relay.read(MOBILE, { conversationId: "conv-1", after: "128" })
    assert.equal(result.events[0].sequence, "129")
    assert.equal(result.events[0].sourceSequence, "129")
  })
})

function expectedProof(source, index) {
  const row = source.entries[index - 1]
  return {
    sourceEpoch: EPOCH, sourceId: row.id, sourceSequence: String(index),
    messageId: row.messageId, bodyHash: row.bodyHash,
  }
}

test("sendEvidence observes real activity status with original SHA/source proof, no body or retry", async () => {
  const events = [
    { type: "activity", activity: { conversationId: "conv-1", sendId: "send-A",
      status: "running", startedAtMs: 123, prompt: "private prompt that must not leak" } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "send-B",
      status: "failed", retractUserMessage: true } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "send-A",
      status: "completed" } },
    { type: "activity", activity: { conversationId: "conv-2", sendId: "send-A",
      status: "failed" } },
  ]
  await withRelay(events, async ({ relay, source, reopen }) => {
    assert.deepEqual(relay.sendEvidence({ backendId: "backend-1", conversationId: "conv-1",
      sendId: "send-A" }), { state: "unknown" }, "No source fetch inside read API")
    assert.equal(source.requests.length, 0)
    assert.equal((await relay.catchUp("backend-1")).received, events.length)
    assert.deepEqual(relay.sendEvidence({ backendId: "backend-1", conversationId: "conv-1",
      sendId: "send-A" }), {
      state: "completed", activity: { status: "completed", ...expectedProof(source, 3) },
    })
    assert.deepEqual(relay.sendEvidence({ backendId: "backend-1", conversationId: "conv-1",
      sendId: "send-B" }), {
      state: "failed", activity: { status: "failed", ...expectedProof(source, 2) },
    })
    assert.deepEqual(relay.sendEvidence({ backendId: "backend-1", conversationId: "conv-2",
      sendId: "send-A" }), {
      state: "failed", activity: { status: "failed", ...expectedProof(source, 4) },
    })
    assert.deepEqual(relay.sendEvidence({ backendId: "backend-1", conversationId: "conv-2",
      sendId: "send-B" }), { state: "unknown" })
    const beforeRead = source.requests.length
    const report = relay.sendEvidence({ backendId: "backend-1", conversationId: "conv-1",
      sendId: "send-A" })
    assert.equal(source.requests.length, beforeRead, "Evidence read MUST NOT fetch upstream")
    assert.equal(JSON.stringify(report).includes("private prompt"), false)
    assert.equal(JSON.stringify(report).includes("bodyJson"), false)
    assert.equal(relay.read(USER, { conversationId: "conv-1" }).events.length, 0,
      "Nested activity is journaled as source, but not projected without verified root ownership")
    relay = reopen()
    assert.equal(relay.sendEvidence({ backendId: "backend-1", conversationId: "conv-1",
      sendId: "send-A" }).state, "completed")
    assert.equal(source.requests.length, beforeRead)
  })
})

test("sendEvidence prefers native send_persisted seal, survives SQLite reopen and never settles client ACK", async () => {
  const entries = [
    { type: "activity", activity: { conversationId: "conv-1", sendId: "send-sealed",
      status: "running", prompt: "do not expose this" } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "send-sealed",
      status: "completed" } },
    { type: "send_persisted", conversationId: "conv-1", sendId: "send-sealed",
      throughPosition: "104", rating: "dislike" },
    { type: "send_persisted", conversationId: "conv-2", sendId: "send-sealed",
      throughPosition: "55" },
  ]
  await withRelay(entries, async ({ relay, source, reopen }) => {
    await relay.catchUp("backend-1")
    const request = { backendId: "backend-1", conversationId: "conv-1", sendId: "send-sealed" }
    const before = relay.read(USER, { conversationId: "conv-1", after: "0" })
    const evidence = relay.sendEvidence(request)
    assert.deepEqual(evidence, {
      state: "persisted",
      activity: { status: "completed", ...expectedProof(source, 2) },
      persisted: { throughPosition: "104", ...expectedProof(source, 3) },
    })
    assert.equal(JSON.stringify(evidence).includes("dislike"), false)
    assert.equal(JSON.stringify(evidence).includes("do not expose this"), false)
    assert.equal(relay.read(USER, { conversationId: "conv-1", after: "0" }).headSequence,
      before.headSequence)
    assert.equal(relay.read(USER, { conversationId: "conv-1" }).events[0].sequence, "1",
      "Evidence never ACKs a device delivery")
    assert.deepEqual(relay.sendEvidence({ ...request, conversationId: "conv-2" }), {
      state: "persisted", persisted: { throughPosition: "55", ...expectedProof(source, 4) },
    })
    relay = reopen()
    assert.deepEqual(relay.sendEvidence(request), evidence)
    assert.equal(relay.read(USER, { conversationId: "conv-1", after: "0" }).headSequence,
      before.headSequence)
  })
})

test("sendEvidence scans 520+ stored source events across pages, owners and later statuses", async () => {
  const events = Array.from({ length: 520 }, (_, index) => ({
    type: "timeline_delta", conversationId: index % 2 ? "conv-2" : "conv-1", ordinal: index,
  }))
  events[4] = { type: "activity", activity: { conversationId: "conv-1",
    sendId: "send-520", status: "running" } }
  events[510] = { type: "activity", activity: { conversationId: "conv-1",
    sendId: "send-520", status: "failed" } }
  events[512] = { type: "activity", activity: { conversationId: "conv-2",
    sendId: "send-520", status: "completed" } }
  events[515] = { type: "send_persisted", conversationId: "conv-1",
    sendId: "send-520", throughPosition: "888" }
  events[518] = { type: "activity", activity: { conversationId: "conv-1",
    sendId: "send-520", status: "completed" } }
  await withRelay(events, async ({ relay, source }) => {
    const caught = await relay.catchUp("backend-1")
    assert.equal(caught.pages, 2)
    assert.equal(caught.cursor, "520")
    const request = { backendId: "backend-1", conversationId: "conv-1", sendId: "send-520" }
    assert.deepEqual(relay.sendEvidence(request), {
      state: "persisted",
      activity: { status: "completed", ...expectedProof(source, 519) },
      persisted: { throughPosition: "888", ...expectedProof(source, 516) },
    })
    assert.deepEqual(relay.sendEvidence({ ...request, conversationId: "conv-2" }), {
      state: "completed", activity: { status: "completed", ...expectedProof(source, 513) },
    })
    assert.deepEqual(relay.sendEvidence({ ...request, sendId: "not-ever-seen" }), {
      state: "unknown",
    })
    assert.deepEqual(source.requests.map(entry => entry.limit), [512, 512])
    assert.equal(source.requests.length, 2, "Evidence reads never page a live backend")
  })
})

test("sendEvidence rejects forged server owner, unknown backend, extra route fields and malformed identity", async () => {
  await withRelay([{ type: "activity", activity: {
    conversationId: "conv-1", sendId: "send-1", status: "running",
  } }], async ({ relay, source }) => {
    await relay.catchUp("backend-1")
    const request = { backendId: "backend-1", conversationId: "conv-1", sendId: "send-1" }
    for (const forged of [
      { ...request, conversationId: "not-owned" },
      { ...request, backendId: "not-configured" },
    ]) assert.throws(() => relay.sendEvidence(forged), issue => issue.type === "permission_denied")
    for (const malformed of [
      null, {}, [], { ...request, sendId: "" }, { ...request, sendId: "a\u0000b" },
      { ...request, sendId: "x".repeat(257) }, { ...request, userId: "owner" },
      { ...request, clientId: "desktop" }, { ...request, priorityLane: "stop" },
      { ...request, viewId: "forged" }, { ...request, bodyJson: JSON.stringify({ type: "activity" }) },
      { ...request, backendId: 3 },
    ]) assert.throws(() => relay.sendEvidence(malformed), issue => issue.type === "invalid_argument")
    assert.equal(source.requests.length, 1)
    assert.equal(relay.sendEvidence(request).state, "running")
  })
})

test("source event bodies containing viewId, secret data, malformed statuses or global scope cannot supply proof", async () => {
  const events = [
    { type: "activity", activity: { conversationId: "conv-1", sendId: "redacted",
      status: "completed", viewId: "private-tab" } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "redacted",
      status: "completed", secret: "unexposed-token" } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "redacted",
      status: "finalized" } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "redacted",
      status: "completed", startedAtMs: "not-a-timestamp" } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "redacted",
      status: "completed", retractUserMessage: false } },
    { type: "activity", activity: { conversationId: "conv-1", sendId: "redacted",
      status: "completed", pauseState: "unknown" } },
    { type: "activity", activity: { conversationId: "other-conversation", sendId: "redacted",
      status: "running" } },
    { type: "send_persisted", conversationId: "other-conversation", sendId: "redacted",
      throughPosition: "12" },
    { type: "send_persisted", conversationId: "conv-1", sendId: "redacted",
      throughPosition: "13", viewId: "private-tab" },
    { type: "send_persisted", conversationId: "conv-1", sendId: "redacted",
      throughPosition: "0013" },
    { type: "global_status", activity: { conversationId: "conv-1", sendId: "redacted",
      status: "completed" } },
  ]
  await withRelay(events, async ({ relay, source, reopen }) => {
    await relay.catchUp("backend-1")
    const input = { backendId: "backend-1", conversationId: "conv-1", sendId: "redacted" }
    assert.deepEqual(relay.sendEvidence(input), { state: "unknown" })
    assert.equal(JSON.stringify(relay.sendEvidence(input)).includes("unexposed-token"), false)
    assert.equal(relay.read(USER, { conversationId: "conv-1" }).events.length, 1,
      "Generic relay may project a root-scoped malformed event; it cannot prove Send")
    relay = reopen()
    assert.deepEqual(relay.sendEvidence(input), { state: "unknown" })
    assert.equal(source.requests.length, 1)
  })
})

test("sendEvidence rechecks stored SHA-256, detects SQLite corruption and never invents proof", async () => {
  await withRelay([{ type: "activity", activity: {
    conversationId: "conv-1", sendId: "send-tamper", status: "running",
  } }], async ({ relay, opts, source }) => {
    await relay.catchUp("backend-1")
    const request = { backendId: "backend-1", conversationId: "conv-1", sendId: "send-tamper" }
    assert.equal(relay.sendEvidence(request).state, "running")
    const db = new DatabaseSync(opts.dbFile)
    try {
      db.prepare("UPDATE source_event SET body_hash=? WHERE backend_id=? AND seq=?")
        .run("sha256:" + "0".repeat(64), "backend-1", "00000000000000000001")
    } finally { db.close() }
    assert.throws(() => relay.sendEvidence(request), issue => issue.type === "integrity_error")
    assert.equal(source.requests.length, 1)
  })
})

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const REAL_ENTRY = resolve(REPO_ROOT, "backend/dist/main.mjs")
const REAL_JOB = resolve(REPO_ROOT, "Debug/job_owner.exe")
const REAL_ELECTRON = resolve(REPO_ROOT, "host/desktop/node_modules/electron/dist/electron.exe")
const realAvailable = process.platform === "win32"
  && [REAL_ENTRY, REAL_JOB, REAL_ELECTRON].every(existsSync)

test("canonical Electron Node Backend /events-after can be consumed and journaled by server", {
  timeout: 90_000,
  skip: realAvailable ? false : "Requires canonical backend build, Windows Electron and Job supervisor",
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-canonical-backend-relay-"))
  const workspace = join(directory, "workspace")
  mkdirSync(workspace)
  let backend
  let relay
  try {
    backend = await startBackendProcess({
      root: REPO_ROOT,
      executable: REAL_ELECTRON,
      entrypoint: REAL_ENTRY,
      jobOwnerExecutable: REAL_JOB,
      workspace,
      conversationId: "new",
      runtimeConfig: resolve(REPO_ROOT, "configs/runtimev2.toml"),
      databaseRoot: join(directory, "database"),
      mcpConfig: resolve(REPO_ROOT, "configs/mcp.toml"),
      modelGrant: "server-event-relay-test-grant",
      startupTimeoutMs: 30_000,
      shutdownTimeoutMs: 30_000,
    })
    const boot = await fetch(backend.apiUrl, {
      method: "POST",
      headers: { "content-type": "application/json",
        "X-HH-Gateway-Owner": backend.ownerToken },
      body: JSON.stringify({ request: { method: "bootstrap" } }),
    })
    assert.equal(boot.status, 200)
    const packet = await boot.json()
    assert.equal(packet.error, null, JSON.stringify(packet.error))
    assert.equal(typeof packet.value.selectedId, "string")
    const replay = await fetch(new URL("events-after?after=0&limit=64", backend.url))
    assert.equal(replay.status, 200)
    const original = await replay.json()
    assert.equal(original.streamId, "chat-workspace")
    assert.match(original.streamEpoch, /^[0-9a-f-]{36}$/)
    relay = openBackendEventRelay(config(join(directory, "server-relay.sqlite"),
      backend.apiUrl, { users: [{ userId: "owner", clientIds: ["desktop", "mobile"],
        conversations: [{ conversationId: packet.value.selectedId,
          backendId: "backend-1" }] }] }))
    const result = await relay.catchUp("backend-1")
    assert.equal(result.streamEpoch, original.streamEpoch)
    assert.equal(result.headSequence, result.cursor)
    assert.ok(BigInt(result.cursor) >= BigInt(original.headSequence))
    const view = relay.read(USER, { conversationId: packet.value.selectedId })
    assert.equal(view.streamEpoch, "gateway-stream-v1")
    assert.ok(view.events.every(event =>
      JSON.parse(event.bodyJson).conversationId === packet.value.selectedId))
  } finally {
    if (relay) relay.close()
    if (backend) await backend.stop()
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  }
})
