import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { openBackendEventRelay } from "../dist/backend_event_relay.public.js"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"

const SOURCE_EPOCH = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const TOKEN = "c".repeat(48)
const BEARERS = {
  desktop: "local-desktop-secret",
  phone: "local-phone-secret",
  other: "other-user-secret",
}
const identities = new Map([
  [BEARERS.desktop, { userId: "alice", clientId: "desktop" }],
  [BEARERS.phone, { userId: "alice", clientId: "phone" }],
  [BEARERS.other, { userId: "bob", clientId: "phone" }],
])
const sha = json => "sha256:" + createHash("sha256").update(json, "utf8").digest("hex")
const event = (body, i) => {
  const bodyJson = JSON.stringify(body)
  return {
    id: SOURCE_EPOCH + "." + i,
    sequence: String(i), messageId: randomUUID(),
    bodyHash: sha(bodyJson), bodyJson,
  }
}
const auth = name => ({ Authorization: "Bearer " + BEARERS[name] })

async function fixture(events = []) {
  const root = mkdtempSync(join(tmpdir(), "hh-sse-client-"))
  const records = events.map((item, index) => event(item, index + 1))
  const sourceReads = []
  const backend = createServer((request, response) => {
    if (request.method !== "GET" || !request.url?.startsWith("/" + TOKEN + "/events-after?")) {
      response.writeHead(404).end()
      return
    }
    const url = new URL(request.url, "http://127.0.0.1")
    const after = url.searchParams.get("after")
    const limit = Number(url.searchParams.get("limit"))
    sourceReads.push({ after, limit, method: request.method })
    if (after !== "0" && !after?.startsWith(SOURCE_EPOCH + ".")) {
      response.writeHead(409).end()
      return
    }
    const last = after === "0" ? 0 : Number(after.slice(SOURCE_EPOCH.length + 1))
    if (!Number.isSafeInteger(last) || last < 0 || last > records.length) {
      response.writeHead(409).end()
      return
    }
    const batch = records.slice(last, last + limit)
    const head = records.length
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({
      streamId: "chat-workspace", streamEpoch: SOURCE_EPOCH,
      headSequence: String(head), nextSequence: String(last + batch.length + 1),
      hasMore: last + batch.length < head, events: batch,
    }))
  })
  await new Promise((done, reject) => {
    backend.once("error", reject)
    backend.listen(0, "127.0.0.1", done)
  })
  const endpoint = "http://127.0.0.1:" + backend.address().port + "/" + TOKEN + "/api"
  const relay = openBackendEventRelay({
    dbFile: join(root, "relay.sqlite"), streamEpoch: "server-client-epoch",
    backends: [{ backendId: "real-source", apiUrl: endpoint }],
    users: [
      { userId: "alice", clientIds: ["desktop", "phone"],
        conversations: [{ conversationId: "alice-1", backendId: "real-source" }] },
      { userId: "bob", clientIds: ["phone"],
        conversations: [{ conversationId: "bob-1", backendId: "real-source" }] },
    ],
  })
  const reads = []
  const acknowledgements = []
  const submits = []
  let http
  try {
    await relay.catchUp("real-source")
    http = await startPrivateGatewayHttp({
      authenticate(token) { return identities.get(token) ?? null },
      submit(principal, request) {
        submits.push({ principal, request })
        return { status: "queued" }
      },
      events(principal, request) {
        reads.push({ principal, request })
        return relay.read(principal, request)
      },
      eventAck(principal, request) {
        acknowledgements.push({ principal, request })
        return relay.ack(principal, request)
      },
    })
  } catch (cause) {
    relay.close()
    backend.closeAllConnections()
    await new Promise(done => backend.close(done))
    rmSync(root, { recursive: true, force: true })
    throw cause
  }
  return {
    url: http.url, sourceReads, reads, acknowledgements, submits,
    async add(...bodies) {
      bodies.forEach(body => records.push(event(body, records.length + 1)))
      return relay.catchUp("real-source")
    },
    delivery(principal, query) { return relay.read(principal, query) },
    async close() {
      await http.close()
      relay.close()
      backend.closeAllConnections()
      await new Promise(done => backend.close(done))
      rmSync(root, { recursive: true, force: true })
    },
  }
}

async function sseClient(url, name, suffix, extraHeaders = {}) {
  const controller = new AbortController()
  const response = await fetch(url + "/v1/events/stream" + suffix, {
    headers: { ...auth(name), ...extraHeaders }, signal: controller.signal,
  })
  if (response.status !== 200)
    return { response, async close() { controller.abort() } }
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8")
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(response.headers.get("access-control-allow-origin"), null)
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf8", { fatal: true })
  let text = ""
  const buffered = []
  function splitFrames() {
    for (;;) {
      const separator = text.indexOf("\n\n")
      if (separator < 0) break
      const frame = text.slice(0, separator).replaceAll("\r", "")
      text = text.slice(separator + 2)
      const id = frame.split("\n").find(line => line.startsWith("id: "))
      const data = frame.split("\n").find(line => line.startsWith("data: "))
      if (data) buffered.push({ id: id?.slice(4), data: JSON.parse(data.slice(6)) })
    }
  }
  async function take(count, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    while (buffered.length < count) {
      const wait = deadline - Date.now()
      if (wait <= 0) assert.fail("SSE stream timed out while reading " + count + " frames")
      let timer
      let item
      try {
        item = await Promise.race([
          reader.read(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Error("SSE read timeout")), wait) }),
        ])
      } finally { clearTimeout(timer) }
      assert.equal(item.done, false, "SSE stream ended before requested frames")
      text += decoder.decode(item.value, { stream: true })
      splitFrames()
    }
    return buffered.splice(0, count)
  }
  return {
    response, take,
    async close() {
      controller.abort()
      try { await reader.cancel() } catch { /* Already aborted. */ }
    },
  }
}

test("TCP SSE reads 520 events across 512 page boundary, resumes exact per-client ID", async t => {
  const sourceEvents = Array.from({ length: 520 }, (_, i) => ({
    type: "session_event", conversationId: "alice-1", ordinal: i,
  }))
  const service = await fixture(sourceEvents)
  t.after(() => service.close())
  const stream = await sseClient(service.url, "desktop", "?conversationId=alice-1&after=0")
  try {
    const values = await stream.take(520)
    assert.deepEqual(values.map(item => item.id), Array.from({ length: 520 },
      (_, index) => String(index + 1)))
    assert.deepEqual(values.map(item => item.data.sequence), values.map(item => item.id))
    assert.equal(values[511].data.sourceSequence, "512")
    assert.equal(values[519].data.sourceSequence, "520")
    assert.deepEqual(values[0].data, {
      streamEpoch: "server-client-epoch",
      ...service.delivery({ userId: "alice", clientId: "desktop" },
        { conversationId: "alice-1", after: "0", limit: 1 }).events[0],
    })
    assert.deepEqual(service.reads.slice(0, 2).map(item => item.request),
      [{ conversationId: "alice-1", after: "0", limit: 512 },
        { conversationId: "alice-1", after: "512", limit: 512 }])
    assert.equal(service.acknowledgements.length, 0,
      "SSE delivery is NOT an implicit applied client ACK")
  } finally { await stream.close() }
  const resumed = await sseClient(service.url, "desktop",
    "?conversationId=alice-1&after=257", { "Last-Event-ID": "257" })
  try {
    const result = await resumed.take(263)
    assert.equal(result[0].id, "258")
    assert.equal(result.at(-1).id, "520")
    assert.equal(service.acknowledgements.length, 0)
  } finally { await resumed.close() }
  assert.equal(service.submits.length, 0)
})

test("two devices and two users never share ACK state or unauthorized conversation outbox", async t => {
  const service = await fixture([
    { type: "delta", conversationId: "alice-1", private: "alice" },
    { type: "delta", conversationId: "bob-1", private: "bob" },
    { type: "delta", conversationId: "alice-1", private: "alice-2" },
  ])
  t.after(() => service.close())
  const a = await sseClient(service.url, "desktop", "?conversationId=alice-1&after=0")
  const b = await sseClient(service.url, "phone", "?conversationId=alice-1&after=0")
  const other = await sseClient(service.url, "other", "?conversationId=bob-1&after=0")
  try {
    const [firstA, firstB, firstOther] = await Promise.all([
      a.take(2), b.take(2), other.take(1),
    ])
    assert.deepEqual(firstA, firstB)
    assert.deepEqual(firstA.map(item => item.id), ["1", "2"])
    assert.deepEqual(firstA.map(item => item.data.sourceSequence), ["1", "3"])
    assert.equal(firstOther[0].id, "1")
    assert.equal(firstOther[0].data.sourceSequence, "2")
    assert.equal(firstOther[0].data.bodyJson.includes("alice"), false)
    assert.equal(firstA[0].data.streamEpoch, "server-client-epoch")
    const ack = await fetch(service.url + "/v1/events/ack", {
      method: "POST", headers: { ...auth("desktop"), "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: "alice-1", sequence: "1",
        bodyHash: firstA[0].data.bodyHash,
      }),
    })
    assert.equal(ack.status, 200)
    assert.equal(await ack.json(), "1")
    assert.equal(service.delivery({ userId: "alice", clientId: "desktop" },
      { conversationId: "alice-1" }).events[0].sequence, "2")
    assert.equal(service.delivery({ userId: "alice", clientId: "phone" },
      { conversationId: "alice-1" }).events[0].sequence, "1")
  } finally { await Promise.all([a.close(), b.close(), other.close()]) }
  const forbidden = await fetch(service.url + "/v1/events/stream?conversationId=bob-1&after=0",
    { headers: auth("desktop") })
  assert.equal(forbidden.status, 502)
  assert.deepEqual(await forbidden.json(), { error: "events_unavailable" })
  const forbidden2 = await fetch(service.url + "/v1/events/stream?conversationId=alice-1&after=0",
    { headers: auth("other") })
  assert.equal(forbidden2.status, 502)
  assert.deepEqual(await forbidden2.json(), { error: "events_unavailable" })
  assert.equal(service.submits.length, 0)
})

test("malformed cursor, conflicting Last-Event-ID, credentials, Host and Origin fail before SSE", async t => {
  const service = await fixture([{ type: "delta", conversationId: "alice-1" }])
  t.after(() => service.close())
  const badQueries = [
    "?conversationId=alice-1", "?conversationId=alice-1&after=01",
    "?conversationId=alice-1&after=-1",
    "?conversationId=alice-1&after=18446744073709551616",
    "?conversationId=alice-1&after=0&after=0",
    "?conversationId=alice-1&after=0&limit=512",
    "?conversationId=alice-1&after=0&priorityLane=P0",
    "?conversationId=alice-1&after=0&userId=bob",
    "?conversationId=alice-1&after=0&conversationId=bob-1",
  ]
  for (const query of badQueries) {
    const response = await fetch(service.url + "/v1/events/stream" + query,
      { headers: auth("desktop") })
    assert.equal(response.status, 400, query)
    assert.deepEqual(await response.json(), { error: "invalid_events_query" })
  }
  for (const [query, headers] of [
    ["?conversationId=alice-1&after=1", { "Last-Event-ID": "0" }],
    ["?conversationId=alice-1", { "Last-Event-ID": "01" }],
    ["?conversationId=alice-1&after=0", { "Last-Event-ID": "18446744073709551616" }],
  ]) {
    const response = await fetch(service.url + "/v1/events/stream" + query,
      { headers: { ...auth("desktop"), ...headers } })
    assert.equal(response.status, 400)
    await response.body.cancel()
  }
  const noBearer = await fetch(service.url
    + "/v1/events/stream?conversationId=alice-1&after=0")
  assert.equal(noBearer.status, 401)
  const origin = await fetch(service.url
    + "/v1/events/stream?conversationId=alice-1&after=0",
  { headers: { ...auth("desktop"), Origin: service.url } })
  assert.equal(origin.status, 403)
  const future = await fetch(service.url
    + "/v1/events/stream?conversationId=alice-1&after=100",
  { headers: auth("desktop") })
  assert.equal(future.status, 502)
  assert.equal(future.headers.get("content-type"), "application/json; charset=utf-8")
  assert.deepEqual(await future.json(), { error: "events_unavailable" })
  const badHost = await new Promise((done, reject) => {
    const url = new URL(service.url)
    const request = connect(Number(url.port), url.hostname, () => {
      request.write("GET /v1/events/stream?conversationId=alice-1&after=0 HTTP/1.1\r\n"
        + "Host: other-host:9999\r\nAuthorization: Bearer "
        + BEARERS.desktop + "\r\nConnection: close\r\n\r\n")
    })
    let head = ""
    request.on("data", chunk => { head += chunk.toString("utf8") })
    request.on("end", () => done(head))
    request.on("error", reject)
  })
  assert.match(badHost, /^HTTP\/1\.1 421 /)
  const repeatedResume = await new Promise((done, reject) => {
    const url = new URL(service.url)
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write("GET /v1/events/stream?conversationId=alice-1&after=0 HTTP/1.1\r\n"
        + "Host: 127.0.0.1:" + url.port + "\r\n"
        + "Authorization: Bearer " + BEARERS.desktop + "\r\n"
        + "Last-Event-ID: 0\r\nLast-Event-ID: 0\r\n"
        + "Connection: close\r\n\r\n")
    })
    let head = ""
    socket.on("data", chunk => { head += chunk.toString("utf8") })
    socket.on("end", () => done(head))
    socket.on("error", reject)
  })
  assert.match(repeatedResume, /^HTTP\/1\.1 400 /)
  assert.equal(service.submits.length, 0)
})

test("idle SSE polls read-only and closes cleanly; later committed event is streamed once", async t => {
  const service = await fixture([])
  t.after(() => service.close())
  const stream = await sseClient(service.url, "desktop", "?conversationId=alice-1&after=0")
  try {
    await delay(750)
    assert.ok(service.reads.length >= 2,
      "Read-only idle poll should remain alive without spinning")
    assert.ok(service.reads.length <= 6,
      "Idle poll unexpectedly spun despite 350ms delay")
    await service.add({ type: "delta", conversationId: "alice-1", value: 1 })
    const [message] = await stream.take(1, 4000)
    assert.equal(message.id, "1")
    assert.equal(JSON.parse(message.data.bodyJson).value, 1)
    assert.equal(service.acknowledgements.length, 0)
  } finally { await stream.close() }
  await delay(100)
  const readsAfterClose = service.reads.length
  await delay(750)
  assert.equal(service.reads.length, readsAfterClose,
    "A disconnected reader must not retain a polling timer")
  const resumed = await sseClient(service.url, "desktop",
    "?conversationId=alice-1", { "Last-Event-ID": "0" })
  try {
    assert.equal((await resumed.take(1))[0].id, "1")
  } finally { await resumed.close() }
})

test("shutdown closes active SSE socket and never leaves a polling timer", async () => {
  const service = await fixture([])
  const stream = await sseClient(service.url, "desktop", "?conversationId=alice-1&after=0")
  const before = service.reads.length
  await service.close()
  await delay(750)
  assert.equal(service.reads.length, before,
    "No read callback may run after server close")
  await stream.close()
  await assert.rejects(fetch(service.url + "/health"))
})

test("when events callback is absent SSE endpoint stays hidden (no token oracle)", async t => {
  const service = await startPrivateGatewayHttp({
    authenticate(token) { return identities.get(token) ?? null },
    submit() { return { status: "queued" } },
  })
  t.after(() => service.close())
  const response = await fetch(service.url + "/v1/events/stream?conversationId=alice-1&after=0",
    { headers: auth("desktop") })
  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), { error: "not_found" })
})

test("invalid or gapped authorized outbox page fails before text/event-stream headers", async t => {
  const service = await startPrivateGatewayHttp({
    authenticate(token) { return identities.get(token) ?? null },
    submit() { return { status: "queued" } },
    events() {
      return {
        streamEpoch: "server-client-epoch",
        headSequence: "5", nextSequence: "1", hasMore: true,
        events: [], // A buggy provider must not silently omit 1..5.
      }
    },
  })
  t.after(() => service.close())
  const response = await fetch(service.url
    + "/v1/events/stream?conversationId=alice-1&after=0",
  { headers: auth("desktop") })
  assert.equal(response.status, 502)
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8")
  assert.deepEqual(await response.json(), { error: "events_unavailable" })
})

test("bounded capacity rejects a 33rd simultaneous authenticated SSE socket", {
  timeout: 20_000,
}, async t => {
  const service = await fixture([])
  t.after(() => service.close())
  const streams = []
  try {
    for (let index = 0; index < 32; index++) {
      const stream = await sseClient(service.url, "desktop",
        "?conversationId=alice-1&after=0")
      assert.equal(stream.response.status, 200)
      streams.push(stream)
    }
    const excess = await fetch(service.url
      + "/v1/events/stream?conversationId=alice-1&after=0",
    { headers: auth("desktop") })
    assert.equal(excess.status, 503)
    assert.deepEqual(await excess.json(), { error: "event_stream_capacity" })
    assert.equal(service.acknowledgements.length, 0)
  } finally { await Promise.all(streams.map(stream => stream.close())) }
})

test("paused raw TCP SSE consumer is terminated on bounded backpressure, without ACK", {
  timeout: 20_000,
}, async t => {
  const bodyJson = JSON.stringify({ type: "delta", conversationId: "alice-1",
    text: "x".repeat(760_000) })
  const bodyHash = sha(bodyJson)
  const large = Array.from({ length: 48 }, (_, index) => ({
    sequence: String(index + 1),
    sourceSequence: String(index + 1),
    sourceId: SOURCE_EPOCH + "." + (index + 1),
    messageId: randomUUID(), bodyHash, bodyJson,
  }))
  let readCount = 0
  let ackCount = 0
  const service = await startPrivateGatewayHttp({
    authenticate(token) { return identities.get(token) ?? null },
    submit() { return { status: "queued" } },
    events(_principal, query) {
      readCount++
      const after = Number(query.after)
      const events = large.slice(after, after + 8)
      const last = after + events.length
      return {
        streamEpoch: "server-client-epoch", headSequence: "48",
        nextSequence: String(last + 1), hasMore: last < 48, events,
      }
    },
    eventAck() { ackCount++; return "1" },
  })
  t.after(() => service.close())
  const url = new URL(service.url)
  const socket = connect(Number(url.port), url.hostname)
  t.after(() => socket.destroy())
  socket.on("error", () => { /* A server-initiated close can reset raw TCP. */ })
  const close = new Promise(done => socket.once("close", done))
  await new Promise((done, reject) => {
    socket.once("error", reject)
    socket.once("connect", done)
  })
  socket.write("GET /v1/events/stream?conversationId=alice-1&after=0 HTTP/1.1\r\n"
    + "Host: 127.0.0.1:" + url.port + "\r\n"
    + "Authorization: Bearer " + BEARERS.desktop + "\r\n"
    + "Connection: keep-alive\r\n\r\n")
  socket.pause() // Deliberately stop draining the peer's send buffer.
  await delay(5500) // Bound includes the 3000ms drain timeout.
  socket.resume()
  await Promise.race([
    close,
    delay(6000).then(() => assert.fail("Slow SSE consumer was not disconnected")),
  ])
  assert.ok(readCount >= 1)
  const readings = readCount
  await delay(650)
  assert.equal(readCount, readings, "Backpressure disconnect must end polling")
  assert.equal(ackCount, 0)
})
