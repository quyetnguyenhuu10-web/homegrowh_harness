import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { startServerMain } from "../runner/dist/main.public.js"

const token = "private-event-relay-" + "q".repeat(48)
const bearerPath = "/" + "a".repeat(48) + "/"

/** Actual HTTP replay protocol, not a synthesized Gateway/Session event. */
async function replayBackend() {
  const epoch = randomUUID()
  const streamId = "chat-workspace"
  const rows = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (request.method === "POST" && url.pathname === bearerPath + "api") {
      let raw = ""
      for await (const part of request) raw += part.toString("utf8")
      const parsed = JSON.parse(raw)
      const sent = parsed.request
      const value = sent?.method === "send" && sent.input?.type === "send"
        ? { accepted: true, sendId: sent.input.id } : null
      if (!value) { response.writeHead(400).end(); return }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ value, error: null }))
      return
    }
    if (request.method !== "GET" || url.pathname !== bearerPath + "events-after") {
      response.writeHead(404).end()
      return
    }
    const cursor = url.searchParams.get("after") ?? "0"
    const limit = Number(url.searchParams.get("limit") ?? "512")
    if (!Number.isInteger(limit) || limit < 1 || limit > 512
      || cursor !== "0" && !cursor.startsWith(epoch + ".")) {
      response.writeHead(409).end()
      return
    }
    const start = cursor === "0" ? 0 : Number(cursor.slice(epoch.length + 1))
    if (!Number.isSafeInteger(start) || start < 0 || start > rows.length) {
      response.writeHead(409).end()
      return
    }
    const events = rows.slice(start, start + limit)
    const nextSequence = String(start + events.length + 1)
    const payload = {
      streamId,
      streamEpoch: epoch,
      headSequence: String(rows.length),
      nextSequence,
      hasMore: start + events.length < rows.length,
      events,
    }
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
    response.end(JSON.stringify(payload))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return {
    apiUrl: "http://127.0.0.1:" + server.address().port + bearerPath + "api",
    add(body) {
      const bodyJson = JSON.stringify(body)
      const sequence = String(rows.length + 1)
      const id = epoch + "." + sequence
      rows.push({ id, sequence, messageId: randomUUID(),
        bodyHash: "sha256:" + createHash("sha256").update(bodyJson).digest("hex"),
        bodyJson })
    },
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function readEvents(serverUrl, conversationId, after = "0") {
  const url = new URL("/v1/events", serverUrl)
  url.searchParams.set("conversationId", conversationId)
  url.searchParams.set("after", after)
  const response = await fetch(url, { headers: { Authorization: "Bearer " + token } })
  assert.equal(response.status, 200)
  return response.json()
}

async function takeSseFrames(reader, count) {
  const frames = []
  const decoder = new TextDecoder()
  let pending = ""
  while (frames.length < count) {
    const part = await reader.read()
    if (part.done) throw Error("Gateway SSE stream closed before expected replay")
    pending += decoder.decode(part.value, { stream: true }).replaceAll("\r\n", "\n")
    let split
    while ((split = pending.indexOf("\n\n")) !== -1) {
      const block = pending.slice(0, split)
      pending = pending.slice(split + 2)
      const data = block.split("\n").find(line => line.startsWith("data: "))
      if (!data) continue
      const id = block.split("\n").find(line => line.startsWith("id: "))
      frames.push({ id: id?.slice(4), data: JSON.parse(data.slice(6)) })
    }
  }
  return frames
}

async function streamEvents(serverUrl, { conversationId, after, lastEventId }) {
  const url = new URL("/v1/events/stream", serverUrl)
  url.searchParams.set("conversationId", conversationId)
  if (after !== undefined) url.searchParams.set("after", after)
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)])
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token,
      ...(lastEventId === undefined ? {} : { "Last-Event-ID": lastEventId }) },
    signal,
  })
  return { response, controller, reader: response.body?.getReader() }
}

test("real server runner consumes verified Backend→Gateway events and serves scoped durable client cursor/ACK", {
  timeout: 25_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-event-runner-integration-"))
  const backend = await replayBackend()
  const configFile = join(dir, "server.json")
  backend.add({ type: "activity", conversationId: "conv-one", value: "first" })
  backend.add({ type: "activity", conversationId: "conv-not-owned", value: "secret" })
  backend.add({ type: "render", conversationId: "conv-one", viewId: "unknown-device-view",
    value: "forbidden-view-packet" })
  backend.add({ type: "activity", conversationId: "conv-one", value: "second" })
  writeFileSync(configFile, JSON.stringify({
    dbFile: join(dir, "gateway.sqlite"), streamEpoch: "stable-server-event-epoch",
    eventRelay: { enabled: true, pollMs: 250 },
    backends: [{ backendId: "local", apiUrl: backend.apiUrl }],
    users: [{ userId: "owner", clientIds: ["desktop", "mobile"],
      conversations: [{ conversationId: "conv-one", backendId: "local" }] }],
  }))
  const env = { HH_SERVER_CONFIG_FILE: configFile, HH_SERVER_INTERNAL_TOKEN: token,
    HH_SERVER_PORT: "0" }
  let service
  try {
    service = await startServerMain(env)
    let feed = await readEvents(service.url, "conv-one")
    assert.equal(feed.events.length, 2)
    assert.deepEqual(feed.events.map(event => event.sequence), ["1", "2"])
    assert.deepEqual(feed.events.map(event => JSON.parse(event.bodyJson).value),
      ["first", "second"])
    assert.equal(feed.events.some(event => event.bodyJson.includes("secret")), false)
    assert.equal(feed.events.some(event => event.bodyJson.includes("forbidden-view")), false)

    // Live Gateway SSE must replay these SAME server journal deliveries,
    // using per-client sequence IDs instead of a second independent stream.
    const firstStream = await streamEvents(service.url, {
      conversationId: "conv-one", after: "0",
    })
    try {
      assert.equal(firstStream.response.status, 200)
      const frames = await takeSseFrames(firstStream.reader, 2)
      assert.deepEqual(frames.map(frame => frame.id), ["1", "2"])
      assert.deepEqual(frames.map(frame => frame.data.bodyHash),
        feed.events.map(event => event.bodyHash))
      assert.deepEqual(frames.map(frame => frame.data.bodyJson),
        feed.events.map(event => event.bodyJson))
      assert.deepEqual(frames.map(frame => frame.data.streamEpoch),
        [feed.streamEpoch, feed.streamEpoch],
        "Gateway SSE must carry the stable client delivery epoch")
    } finally { firstStream.controller.abort() }

    const unauthorized = await fetch(new URL("/v1/events?conversationId=conv-one", service.url))
    assert.equal(unauthorized.status, 401)
    const ack = await fetch(new URL("/v1/events/ack", service.url), {
      method: "POST",
      headers: { Authorization: "Bearer " + token,
        "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "conv-one",
        sequence: "1", bodyHash: feed.events[0].bodyHash }),
    })
    assert.equal(ack.status, 200)
    assert.deepEqual(await ack.json(), { status: "cursor_applied", cursor: "1" })
    feed = await readEvents(service.url, "conv-one", "1")
    assert.deepEqual(feed.events.map(event => event.sequence), ["2"])
    const wrongAck = await fetch(new URL("/v1/events/ack", service.url), {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "conv-one", sequence: "2",
        bodyHash: "sha256:" + "0".repeat(64) }),
    })
    assert.notEqual(wrongAck.status, 200)

    backend.add({ type: "activity", conversationId: "conv-one", value: "third" })
    const until = Date.now() + 8_000
    for (;;) {
      feed = await readEvents(service.url, "conv-one", "2")
      if (feed.events.length) break
      assert.ok(Date.now() < until, "server-owned read-only replay poll did not deliver event")
      await delay(50)
    }
    assert.deepEqual(feed.events.map(event => event.sequence), ["3"])
    assert.equal(JSON.parse(feed.events[0].bodyJson).value, "third")
    const reconnected = await streamEvents(service.url, {
      conversationId: "conv-one", lastEventId: "2",
    })
    try {
      assert.equal(reconnected.response.status, 200)
      const frames = await takeSseFrames(reconnected.reader, 1)
      assert.equal(frames[0].id, "3")
      assert.equal(frames[0].data.streamEpoch, feed.streamEpoch)
      assert.equal(frames[0].data.bodyJson, feed.events[0].bodyJson)
      assert.equal(frames[0].data.bodyHash, feed.events[0].bodyHash)
    } finally { reconnected.controller.abort() }
    await service.close()
    service = null

    // Reopening the same Server SQLite must not duplicate source delivery or
    // rewind the independently applied client cursor after HTTP ACK loss.
    service = await startServerMain(env)
    feed = await readEvents(service.url, "conv-one", "1")
    assert.deepEqual(feed.events.map(event => event.sequence), ["2", "3"])

    // A source-backed Send diagnostic never equates a command admission with
    // native completion. Before the verified Backend event arrives the only
    // truthful answer is "unknown" (no safe-to-retry inference).
    const sendId = "send-evidence-01"
    const authorized = { Authorization: "Bearer " + token }
    const admitted = await fetch(new URL("/v1/commands", service.url), {
      method: "POST",
      headers: { ...authorized, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "proof-outer-01",
        command: { method: "send", conversationId: "conv-one",
          input: { type: "send", id: sendId, conversationId: "conv-one",
            text: "recovery proof", items: { model_id: "fake-1", access: "none" } } } }),
    })
    assert.equal(admitted.status, 202)
    const evidenceUrl = new URL("/v1/sends/evidence", service.url)
    evidenceUrl.searchParams.set("conversationId", "conv-one")
    evidenceUrl.searchParams.set("sendId", sendId)
    let evidence = await fetch(evidenceUrl, { headers: authorized })
    assert.equal(evidence.status, 200)
    assert.equal((await evidence.json()).evidence.state, "unknown")
    backend.add({ type: "activity", activity: {
      conversationId: "conv-one", sendId, status: "running", startedAtMs: 1,
    } })
    backend.add({ type: "send_persisted", conversationId: "conv-one",
      sendId, throughPosition: "12" })
    const proofUntil = Date.now() + 8_000
    let observed
    for (;;) {
      evidence = await fetch(evidenceUrl, { headers: authorized })
      assert.equal(evidence.status, 200)
      observed = await evidence.json()
      if (observed.evidence.state === "persisted") break
      assert.ok(Date.now() < proofUntil, "Gateway did not ingest verified Send evidence")
      await delay(50)
    }
    assert.equal(observed.reserved, true)
    assert.equal(observed.evidence.persisted.throughPosition, "12")
    assert.equal(observed.recordedProofCount, 2,
      "Both native activity and persisted proof should be recorded exactly once")
    evidence = await fetch(evidenceUrl, { headers: authorized })
    assert.equal((await evidence.json()).recordedProofCount, 2,
      "Reading evidence repeatedly is idempotent and does not replay Send")
    const unknownClaim = new URL(evidenceUrl)
    unknownClaim.searchParams.set("sendId", "not-claimed")
    assert.equal((await fetch(unknownClaim, { headers: authorized })).status, 404)
  } finally {
    if (service) await service.close()
    await backend.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
})
