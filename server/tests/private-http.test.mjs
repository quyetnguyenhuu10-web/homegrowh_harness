import assert from "node:assert/strict"
import { timingSafeEqual } from "node:crypto"
import { request as nodeRequest } from "node:http"
import { test } from "node:test"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"

const TOKENS = [
  { token: "secret-local-alice", principal: { userId: "alice", clientId: "desktop" } },
  { token: "secret-local-bob", principal: { userId: "bob", clientId: "phone" } },
  { token: "secret-local-alice-phone", principal: { userId: "alice", clientId: "phone" } },
]
const auth = (token) => {
  const input = Buffer.from(token, "utf8")
  for (const entry of TOKENS) {
    const trusted = Buffer.from(entry.token, "utf8")
    if (input.length === trusted.length && timingSafeEqual(input, trusted))
      return entry.principal
  }
  return null
}
const bearer = (token = TOKENS[0].token) => ({ Authorization: "Bearer " + token })
const command = (method, conversationId = "convo-1") => {
  if (method === "cancel") return { method, conversationId }
  if (method === "pause") return { method, conversationId, sendId: "send-1" }
  if (method === "edit_draft")
    return { method, conversationId, draftId: "draft-1", text: "edited" }
  return { method, conversationId }
}
const body = (requestId, method, conversationId) =>
  ({ requestId, command: command(method, conversationId) })

async function post(url, request, options = {}) {
  return await fetch(url + "/v1/commands", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...bearer(), ...options.headers },
    body: typeof request === "string" || Buffer.isBuffer(request)
      ? request : JSON.stringify(request),
    ...("method" in options ? { method: options.method } : {}),
  })
}
async function read(response) {
  const result = await response.json()
  assert.equal(response.headers.get("access-control-allow-origin"), null)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
  return result
}
async function fixture(overrides = {}) {
  const calls = []
  const lookups = []
  const receipts = new Map()
  const service = await startPrivateGatewayHttp({
    authenticate: auth,
    async submit(principal, request) {
      calls.push({ principal, request })
      const result = { status: "queued", requestId: request.requestId,
        userId: principal.userId, method: request.command.method }
      receipts.set(JSON.stringify([principal.userId, principal.clientId, request.requestId]), result)
      return result
    },
    async receipt(principal, requestId, lookup) {
      lookups.push({ principal, requestId, lookup })
      return receipts.get(JSON.stringify([principal.userId, principal.clientId, requestId])) ?? null
    },
    ...overrides,
  })
  return { ...service, calls, lookups, receipts }
}

test("start/close: fixed IPv4 loopback, exact unauthenticated health and no CORS", async () => {
  const service = await fixture()
  assert.match(service.url, /^http:\/\/127\.0\.0\.1:[0-9]+$/)
  const port = Number(new URL(service.url).port)
  assert.ok(port > 0 && port <= 65535)
  const response = await fetch(service.url + "/health")
  assert.equal(response.status, 200)
  assert.deepEqual(await read(response), { status: "ready", scope: "local_only" })
  const closing = service.close()
  assert.equal(service.close(), closing)
  await closing
  await service.close()
  await assert.rejects(fetch(service.url + "/health"))
})

test("submit routes cancel, edit_draft and pause with exact trusted principal and body", async (t) => {
  const service = await fixture()
  t.after(() => service.close())
  for (const method of ["cancel", "edit_draft", "pause"]) {
    const original = body("req-" + method, method)
    const response = await post(service.url, original)
    assert.equal(response.status, 202)
    assert.deepEqual(await read(response), {
      status: "queued", requestId: original.requestId, userId: "alice", method,
    })
  }
  assert.equal(service.calls.length, 3)
  assert.deepEqual(service.calls.map(value => value.request.command.method),
    ["cancel", "edit_draft", "pause"])
  for (const entry of service.calls) {
    assert.deepEqual(entry.principal, { userId: "alice", clientId: "desktop" })
    assert.deepEqual(Object.keys(entry.request), ["requestId", "command"])
    assert.equal(Object.hasOwn(entry.request.command, "userId"), false)
    assert.equal(Object.hasOwn(entry.request.command, "priorityLane"), false)
  }
})

test("Bearer required, duplicate Authorization rejected, callback never invoked for unauthorized input",
  async t => {
    const service = await fixture()
    t.after(() => service.close())
    const payload = body("no-auth", "cancel")
    const missing = await fetch(service.url + "/v1/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(missing.status, 401)
    assert.deepEqual(await read(missing), { error: "unauthorized" })
    assert.equal(missing.headers.get("www-authenticate"), "Bearer")
    for (const header of ["Basic xyz", "Bearer invalid-token", "Bearer ", "Bearer secret-local-alice bob"]) {
      const denied = await post(service.url, payload, { headers: { Authorization: header } })
      assert.equal(denied.status, 401)
      assert.deepEqual(await read(denied), { error: "unauthorized" })
    }
    assert.equal(service.calls.length, 0)
    const duplicate = await new Promise((resolve, reject) => {
      const raw = Buffer.from(JSON.stringify(payload))
      const url = new URL(service.url + "/v1/commands")
      const req = nodeRequest({
        hostname: url.hostname, port: url.port, path: url.pathname, method: "POST",
        headers: [
          "Content-Type", "application/json",
          "Authorization", "Bearer secret-local-alice",
          "Authorization", "Bearer secret-local-bob",
          "Content-Length", String(raw.byteLength),
        ],
      }, response => {
        response.resume()
        response.on("end", () => resolve(response.statusCode))
      })
      req.on("error", reject)
      req.end(raw)
    })
    // Node's HTTP parser rejects duplicate Authorization before request dispatch.
    assert.equal(duplicate, 400)
    assert.equal(service.calls.length, 0)
  })

test("same-origin and cross-origin Origin are both refused; forged Host and CORS preflight blocked",
  async t => {
    const service = await fixture()
    t.after(() => service.close())
    const payload = body("origin-test", "pause")
    for (const origin of [service.url, "https://evil.example", "null"]) {
      const response = await post(service.url, payload, {
        headers: { Origin: origin },
      })
      assert.equal(response.status, 403)
      assert.deepEqual(await read(response), { error: "origin_forbidden" })
    }
    const preflight = await fetch(service.url + "/v1/commands", {
      method: "OPTIONS", headers: { Origin: "https://evil.example",
        "Access-Control-Request-Method": "POST" },
    })
    assert.equal(preflight.status, 403)
    assert.deepEqual(await read(preflight), { error: "origin_forbidden" })
    const hostile = await new Promise((resolve, reject) => {
      const address = new URL(service.url + "/health")
      const req = nodeRequest({
        hostname: address.hostname, port: address.port,
        path: address.pathname, method: "GET",
        headers: { Host: "attacker.example" },
      }, response => {
        const parts = []
        response.on("data", chunk => parts.push(chunk))
        response.on("end", () => resolve({
          status: response.statusCode,
          body: JSON.parse(Buffer.concat(parts).toString("utf8")),
        }))
      })
      req.on("error", reject)
      req.end()
    })
    assert.equal(hostile.status, 421)
    assert.deepEqual(hostile.body, { error: "invalid_host" })
    assert.equal(service.calls.length, 0)
  })

test("unknown path/command 404; wrong HTTP verb 405 with Allow; unsupported media type 415",
  async t => {
    const service = await fixture()
    t.after(() => service.close())
    const unknown = await fetch(service.url + "/v1/does-not-exist")
    assert.equal(unknown.status, 404)
    assert.deepEqual(await read(unknown), { error: "not_found" })
    const query = await fetch(service.url + "/health?secret=bad")
    assert.equal(query.status, 404)
    const wrong = await fetch(service.url + "/v1/commands")
    assert.equal(wrong.status, 405)
    assert.equal(wrong.headers.get("allow"), "POST")
    assert.deepEqual(await read(wrong), { error: "method_not_allowed" })
    const wrongHealth = await fetch(service.url + "/health", { method: "POST" })
    assert.equal(wrongHealth.status, 405)
    assert.equal(wrongHealth.headers.get("allow"), "GET")
    const unsupported = await post(service.url, body("unknown", "unimplemented_method"))
    assert.equal(unsupported.status, 404)
    assert.deepEqual(await read(unsupported), { error: "unknown_command_method" })
    const incompleteSend = await post(service.url, body("missing-send-input", "send"))
    assert.equal(incompleteSend.status, 400,
      "Send is supported only with the exact, text-only ChatInput contract")
    assert.deepEqual(await read(incompleteSend), { error: "invalid_command" })
    for (const type of ["text/plain", "application/json; charset=iso-8859-1"]) {
      const invalid = await post(service.url, body("media", "cancel"),
        { headers: { "Content-Type": type } })
      assert.equal(invalid.status, 415)
      assert.deepEqual(await read(invalid), { error: "unsupported_media_type" })
    }
    const allowed = await post(service.url, body("utf8", "cancel"),
      { headers: { "Content-Type": "application/json; charset=UTF-8" } })
    assert.equal(allowed.status, 202)
    assert.equal(service.calls.length, 1)
  })

test("exact JSON validation rejects userId/backendId/priorityLane and unknown nested fields",
  async t => {
    const service = await fixture()
    t.after(() => service.close())
    const baseline = body("validated", "edit_draft")
    const invalid = [
      { ...baseline, userId: "forged" },
      { ...baseline, backendId: "backend-evil" },
      { ...baseline, command: { ...baseline.command, priorityLane: "stop" } },
      { ...baseline, command: { ...baseline.command, userId: "alice" } },
      { ...baseline, command: { ...baseline.command, extra: 1 } },
      { ...baseline, command: { ...baseline.command, draftId: "" } },
      { ...baseline, command: { ...baseline.command, text: null } },
      { ...baseline, command: { ...baseline.command, conversationId: 3 } },
      { requestId: "wrong", command: { method: "pause", conversationId: "c" } },
      { requestId: "wrong", command: { method: "cancel", conversationId: "c", sendId: "s" } },
      { requestId: "wrong", command: { method: "edit_draft", conversationId: "c", draftId: "d" } },
      { requestId: "", command: command("cancel") },
      { requestId: "bad\nid", command: command("cancel") },
      { requestId: "x".repeat(257), command: command("cancel") },
      [baseline],
      null,
      {},
      JSON.stringify("a string"),
    ]
    for (const payload of invalid) {
      const response = await post(service.url, payload)
      assert.equal(response.status, 400, JSON.stringify(payload)?.slice(0, 100))
      assert.deepEqual(await read(response), { error: "invalid_command" })
    }
    assert.equal(service.calls.length, 0)
    const valid = await post(service.url, baseline)
    assert.equal(valid.status, 202)
    assert.equal(service.calls.length, 1)
  })

test("invalid/truncated UTF-8, malformed JSON and empty body produce HTTP 400",
  async t => {
    const service = await fixture()
    t.after(() => service.close())
    const invalidInputs = [
      '{"requestId":',
      "{this is not JSON}",
      "[]",
      "null",
      "",
      Buffer.from([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x7d]),
    ]
    for (const payload of invalidInputs) {
      const response = await post(service.url, payload)
      assert.equal(response.status, 400)
      const result = await read(response)
      assert.ok(result.error === "invalid_json" || result.error === "invalid_command")
    }
    assert.equal(service.calls.length, 0)
  })

test("preflight Content-Length and chunked body overflow both return 413, no submit",
  async t => {
    const service = await fixture({ maxBodyBytes: 100 })
    t.after(() => service.close())
    const response = await post(service.url, body("huge", "edit_draft"),
      { headers: { "Content-Type": "application/json" } })
    assert.equal(response.status, 413)
    assert.deepEqual(await read(response), { error: "body_too_large" })

    const chunked = await new Promise((resolve, reject) => {
      const target = new URL(service.url + "/v1/commands")
      const req = nodeRequest({
        hostname: target.hostname, port: target.port, path: target.pathname,
        method: "POST", headers: { ...bearer(), "Content-Type": "application/json",
          "Transfer-Encoding": "chunked" },
      }, result => {
        const received = []
        result.on("data", chunk => received.push(chunk))
        result.on("end", () => {
          resolve({ status: result.statusCode, body: Buffer.concat(received).toString("utf8") })
        })
      })
      req.on("error", reject)
      req.write("{")
      req.end('"x":"' + "x".repeat(200) + '"}')
    })
    assert.equal(chunked.status, 413)
    assert.deepEqual(JSON.parse(chunked.body), { error: "body_too_large" })
    assert.equal(service.calls.length, 0)
  })

test("receipt is optional, owner-scoped and never synthesizes missing/failed status", async t => {
  const service = await fixture()
  t.after(() => service.close())
  const valid = body("receipt-A", "edit_draft", "project-A")
  assert.equal((await post(service.url, valid)).status, 202)
  const own = await fetch(service.url + "/v1/receipts/receipt-A", { headers: bearer() })
  assert.equal(own.status, 200)
  assert.deepEqual(await read(own), {
    status: "queued", requestId: "receipt-A", userId: "alice", method: "edit_draft",
  })
  assert.equal(service.lookups.length, 1)
  assert.deepEqual(service.lookups[0], {
    principal: { userId: "alice", clientId: "desktop" },
    requestId: "receipt-A",
    lookup: { requestId: "receipt-A", conversationId: "project-A", method: "edit_draft" },
  })

  const other = await fetch(service.url + "/v1/receipts/receipt-A", {
    headers: bearer(TOKENS[1].token),
  })
  assert.equal(other.status, 404)
  assert.deepEqual(await read(other), { error: "receipt_not_found" })
  const unauthed = await fetch(service.url + "/v1/receipts/receipt-A")
  assert.equal(unauthed.status, 401)
  const unissued = await fetch(service.url + "/v1/receipts/unknown", { headers: bearer() })
  assert.equal(unissued.status, 404)
  assert.equal(service.lookups.length, 1)

  const forged = await post(service.url, {
    requestId: "receipt-A", command: command("pause", "project-B"),
  })
  assert.equal(forged.status, 409)
  assert.deepEqual(await read(forged), { error: "request_id_conflict" })
  assert.equal(service.calls.length, 1)
  assert.equal(service.lookups[0].lookup.conversationId, "project-A")
  service.receipts.delete(JSON.stringify(["alice", "desktop", "receipt-A"]))
  const missing = await fetch(service.url + "/v1/receipts/receipt-A", { headers: bearer() })
  assert.equal(missing.status, 404)
  assert.deepEqual(await read(missing), { error: "receipt_not_found" })
})

test("View Page cannot use unscheduled /v1/commands or invent a second HTTP mutation path", async t => {
  const service = await fixture()
  t.after(() => service.close())
  const page = { method: "view_page", conversationId: "convo-1",
    viewId: "view-server-issued", pageRequestId: 21, direction: "older" }
  const variants = [page,
    { ...page, backendId: "foreign" },
    { ...page, clientId: "phone", priorityLane: "stop" },
    { ...page, requestId: "forged-forwarding-id", userId: "alice" }]
  for (const [index, command] of variants.entries()) {
    const response = await post(service.url, { requestId: "view-" + index, command })
    assert.equal(response.status, 404)
    assert.deepEqual(await read(response), { error: "unknown_command_method" })
  }
  for (const path of ["/v1/view-commands", "/v1/views/view-server-issued/command"] ) {
    const response = await fetch(service.url + path, { method: "POST",
      headers: { ...bearer(), "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "view-new-path", command: page }) })
    assert.equal(response.status, 404)
    assert.deepEqual(await read(response), { error: "not_found" })
  }
  assert.equal(service.calls.length, 0, "No unscheduled P3 View mutation reaches Server submit")
})

test("GET receipts absent when no callback, even for an admitted request", async t => {
  const service = await fixture({ receipt: undefined })
  t.after(() => service.close())
  assert.equal((await post(service.url, body("no-receipt", "cancel"))).status, 202)
  const response = await fetch(service.url + "/v1/receipts/no-receipt", { headers: bearer() })
  assert.equal(response.status, 404)
  assert.deepEqual(await read(response), { error: "not_found" })
})

test("opaque auth/submit/receipt failures are fail-closed; secret is never in response", async t => {
  let submitCount = 0
  const secret = "private-backend-secret-unsafe-to-expose"
  const service = await fixture({
    authenticate(token) {
      if (token === "throw-auth") throw new Error(secret)
      return auth(token)
    },
    async submit() {
      submitCount++
      throw new Error(secret)
    },
    async receipt() { throw new Error(secret) },
  })
  t.after(() => service.close())
  const invalid = await post(service.url, body("t", "cancel"),
    { headers: bearer("throw-auth") })
  assert.equal(invalid.status, 401)
  assert.equal((await invalid.text()).includes(secret), false)
  const failed = await post(service.url, body("t", "cancel"))
  assert.equal(failed.status, 502)
  assert.deepEqual(await read(failed), { error: "submit_unavailable" })
  assert.equal(submitCount, 1)
  const receipt = await fetch(service.url + "/v1/receipts/t", { headers: bearer() })
  assert.equal(receipt.status, 502)
  assert.deepEqual(await read(receipt), { error: "receipt_unavailable" })
  const none = await fixture({ async submit() { return undefined } })
  t.after(() => none.close())
  const noResult = await post(none.url, body("none", "pause"))
  assert.equal(noResult.status, 502)
  assert.deepEqual(await read(noResult), { error: "submit_unavailable" })
})

test("128 concurrent real HTTP POSTs preserve authenticated identity; no server-wide busy lock",
  async t => {
    const service = await fixture({
      async submit(principal, request) {
        await new Promise(resolve => setTimeout(resolve, request.requestId.length % 4))
        service.calls.push({ principal, request })
        return { status: "queued", requestId: request.requestId, principal }
      },
    })
    t.after(() => service.close())
    const count = 128
    const results = await Promise.all(Array.from({ length: count }, (_, index) => {
      const isBob = index % 3 === 0
      const user = isBob ? TOKENS[1] : TOKENS[0]
      const requestId = "concurrent-" + index
      return post(service.url, body(requestId, index % 2 ? "edit_draft" : "cancel"), {
        headers: bearer(user.token),
      }).then(async response => ({
        status: response.status, result: await read(response),
        requestId, user: user.principal,
      }))
    }))
    assert.equal(results.length, count)
    for (const result of results) {
      assert.equal(result.status, 202)
      assert.deepEqual(result.result, {
        status: "queued", requestId: result.requestId, principal: result.user,
      })
    }
    assert.equal(service.calls.length, count)
    assert.equal(new Set(service.calls.map(entry =>
      entry.principal.userId + "/" + entry.request.requestId)).size, count)
  })

test("invalid server settings and occupied port fail without stealing listener", async t => {
  for (const options of [
    { port: -1 }, { port: 65536 }, { port: 1.25 },
    { maxBodyBytes: -5 }, { maxBodyBytes: 0 }, { maxBodyBytes: 16_777_217 },
  ]) {
    await assert.rejects(startPrivateGatewayHttp({ authenticate: auth,
      async submit() { return { status: "queued" } }, ...options }))
  }
  const service = await fixture()
  t.after(() => service.close())
  const port = Number(new URL(service.url).port)
  await assert.rejects(startPrivateGatewayHttp({
    port, authenticate: auth, async submit() { return { status: "queued" } },
  }), error => error.code === "EADDRINUSE")
  const health = await fetch(service.url + "/health")
  assert.equal(health.status, 200)
  assert.equal((await read(health)).status, "ready")
})

test("GET events and POST durable ACK forward only authenticated identity and validated scope", async t => {
  const reads = []
  const acknowledgements = []
  const hash = "sha256:" + "a".repeat(64)
  const service = await fixture({
    events(principal, query) {
      reads.push({ principal, query })
      if (principal.userId !== "alice" || principal.clientId !== "desktop"
        || query.conversationId !== "convo-1")
        throw new Error("private-backend-secret")
      return { conversationId: query.conversationId, events: [{ sequence: "1", bodyHash: hash }],
        nextSequence: "1", hasMore: false }
    },
    eventAck(principal, query) {
      acknowledgements.push({ principal, query })
      if (principal.userId !== "alice" || principal.clientId !== "desktop"
        || query.conversationId !== "convo-1")
        throw new Error("private-backend-secret")
      if (query.sequence !== "1" || query.bodyHash !== hash)
        throw new Error("private-backend-secret")
      return query.sequence
    },
  })
  t.after(() => service.close())

  const query = "/v1/events?conversationId=convo-1&after=0&limit=512"
  const response = await fetch(service.url + query, { headers: bearer() })
  assert.equal(response.status, 200)
  assert.deepEqual(await read(response), {
    conversationId: "convo-1", events: [{ sequence: "1", bodyHash: hash }],
    nextSequence: "1", hasMore: false,
  })
  assert.deepEqual(reads[0], {
    principal: { userId: "alice", clientId: "desktop" },
    query: { conversationId: "convo-1", after: "0", limit: 512 },
  })
  const defaults = await fetch(service.url + "/v1/events?conversationId=convo-1",
    { headers: bearer() })
  assert.equal(defaults.status, 200)
  await read(defaults)
  assert.deepEqual(reads[1].query, { conversationId: "convo-1" })

  const ack = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ conversationId: "convo-1", sequence: "1", bodyHash: hash }),
  })
  assert.equal(ack.status, 200)
  assert.equal(await read(ack), "1")
  assert.deepEqual(acknowledgements[0], {
    principal: { userId: "alice", clientId: "desktop" },
    query: { conversationId: "convo-1", sequence: "1", bodyHash: hash },
  })
  const duplicate = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "convo-1", sequence: "1", bodyHash: hash }),
  })
  assert.equal(duplicate.status, 200)
  assert.equal(await read(duplicate), "1")
  const future = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "convo-1", sequence: "2", bodyHash: hash }),
  })
  assert.equal(future.status, 502)
  assert.deepEqual(await read(future), { error: "event_ack_unavailable" })
  const wrongHash = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "convo-1", sequence: "1",
      bodyHash: "sha256:" + "b".repeat(64) }),
  })
  assert.equal(wrongHash.status, 502)
  assert.deepEqual(await read(wrongHash), { error: "event_ack_unavailable" })
  assert.equal(service.calls.length, 0, "reading/acknowledging events must not submit commands")

  const other = await fetch(service.url + query, { headers: bearer(TOKENS[1].token) })
  assert.equal(other.status, 502)
  assert.deepEqual(await read(other), { error: "events_unavailable" })
  assert.deepEqual(reads.at(-1).principal, { userId: "bob", clientId: "phone" })
  const otherDevice = await fetch(service.url + query, { headers: bearer(TOKENS[2].token) })
  assert.equal(otherDevice.status, 502)
  assert.deepEqual(await read(otherDevice), { error: "events_unavailable" })
  assert.deepEqual(reads.at(-1).principal, { userId: "alice", clientId: "phone" })
  const wrong = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(TOKENS[1].token), "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "convo-1", sequence: "1", bodyHash: hash }),
  })
  assert.equal(wrong.status, 502)
  assert.deepEqual(await read(wrong), { error: "event_ack_unavailable" })
  assert.deepEqual(acknowledgements.at(-1).principal, { userId: "bob", clientId: "phone" })
})

test("events reject bad query fields, duplicate keys, cursors, limits and malformed URL escaping", async t => {
  const calls = []
  const service = await fixture({ events(principal, query) {
    calls.push({ principal, query })
    return { events: [], hasMore: false }
  } })
  t.after(() => service.close())
  const invalid = [
    "", "?", "?after=0", "?conversationId=", "?conversationId=convo-1&after=",
    "?conversationId=convo-1&after=-1", "?conversationId=convo-1&after=1.0",
    "?conversationId=convo-1&after=01", "?conversationId=convo-1&after=1e3",
    "?conversationId=convo-1&after=18446744073709551616",
    "?conversationId=convo-1&after=99999999999999999999",
    "?conversationId=convo-1&limit=0", "?conversationId=convo-1&limit=513",
    "?conversationId=convo-1&limit=01", "?conversationId=convo-1&limit=1.5",
    "?conversationId=convo-1&userId=alice", "?conversationId=convo-1&clientId=desktop",
    "?conversationId=convo-1&backendId=backend-2",
    "?conversationId=convo-1&priorityLane=stop", "?conversationId=convo-1&viewId=forged",
    "?conversationId=convo-1&conversationId=convo-2", "?conversationId=convo-1&limit=1&limit=2",
    "?conversationId=convo-1&after=0&after=1", "?conversationId=convo-1&empty=",
    "?conversationId=%FF", "?conversationId=%ZZ", "?conversationId=convo-1&",
    "?conversationId=convo-1" + "x".repeat(2049),
  ]
  for (const query of invalid) {
    const response = await fetch(service.url + "/v1/events" + query,
      { headers: bearer() })
    assert.equal(response.status, 400, query.slice(0, 80))
    assert.deepEqual(await read(response), { error: "invalid_events_query" })
  }
  assert.equal(calls.length, 0)
  const max = await fetch(service.url + "/v1/events?conversationId=convo-1&after=18446744073709551615&limit=1",
    { headers: bearer() })
  assert.equal(max.status, 200)
  await read(max)
  assert.deepEqual(calls[0].query, {
    conversationId: "convo-1", after: "18446744073709551615", limit: 1,
  })
})

test("events/ack rejects malformed JSON, unknown fields, bad hash and overlong payload", async t => {
  const calls = []
  const service = await fixture({ maxBodyBytes: 256, eventAck(principal, ack) {
    calls.push({ principal, ack })
    return { status: "applied" }
  } })
  t.after(() => service.close())
  const good = { conversationId: "convo-1", sequence: "1", bodyHash: "sha256:" + "a".repeat(64) }
  const invalid = [
    { ...good, userId: "bob" }, { ...good, backendId: "backend-1" },
    { ...good, priority: "stop" }, { ...good, viewId: "forged" },
    { ...good, sequence: 1 }, { ...good, sequence: "0" },
    { ...good, sequence: "001" }, { ...good, sequence: "1.1" },
    { ...good, sequence: "18446744073709551616" },
    { ...good, bodyHash: "sha256:" + "A".repeat(64) },
    { ...good, bodyHash: "sha256:" + "z".repeat(64) },
    { ...good, bodyHash: "sha256:" + "a".repeat(63) },
    { ...good, bodyHash: "a".repeat(64) },
    { ...good, conversationId: "" }, { ...good, conversationId: "x\ny" },
    { ...good, unknown: {} }, [], null, {},
  ]
  for (const payload of invalid) {
    const response = await fetch(service.url + "/v1/events/ack", {
      method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(response.status, 400, JSON.stringify(payload)?.slice(0, 80))
    assert.deepEqual(await read(response), { error: "invalid_event_ack" })
  }
  for (const malformed of ["{", "", Buffer.from([0xff])]) {
    const response = await fetch(service.url + "/v1/events/ack", {
      method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
      body: malformed,
    })
    assert.equal(response.status, 400)
    assert.deepEqual(await read(response), { error: "invalid_json" })
  }
  const oversized = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
    body: JSON.stringify({ ...good, conversationId: "x".repeat(250) }),
  })
  assert.equal(oversized.status, 413)
  assert.deepEqual(await read(oversized), { error: "body_too_large" })
  const invalidContent = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "text/plain" },
    body: JSON.stringify(good),
  })
  assert.equal(invalidContent.status, 415)
  assert.deepEqual(await read(invalidContent), { error: "unsupported_media_type" })
  assert.equal(calls.length, 0)
})

test("events routes preserve method/auth/host/origin restrictions; unavailable hooks are hidden", async t => {
  const unavailable = await fixture()
  t.after(() => unavailable.close())
  const missing = await fetch(unavailable.url + "/v1/events?conversationId=convo-1",
    { headers: bearer() })
  assert.equal(missing.status, 404)
  assert.deepEqual(await read(missing), { error: "not_found" })
  const missingAck = await fetch(unavailable.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "convo-1", sequence: "1", bodyHash: "sha256:" + "a".repeat(64) }),
  })
  assert.equal(missingAck.status, 404)
  await read(missingAck)
  const service = await fixture({
    events() { return { events: [] } }, eventAck() { return { status: "applied" } },
  })
  t.after(() => service.close())
  const unauthed = await fetch(service.url + "/v1/events?conversationId=convo-1")
  assert.equal(unauthed.status, 401)
  assert.deepEqual(await read(unauthed), { error: "unauthorized" })
  const noAuthAck = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: "convo-1", sequence: "1", bodyHash: "sha256:" + "a".repeat(64) }),
  })
  assert.equal(noAuthAck.status, 401)
  await read(noAuthAck)
  const wrongVerb = await fetch(service.url + "/v1/events?conversationId=convo-1", {
    method: "POST", headers: { ...bearer() },
  })
  assert.equal(wrongVerb.status, 405)
  assert.equal(wrongVerb.headers.get("allow"), "GET")
  await read(wrongVerb)
  const wrongAckVerb = await fetch(service.url + "/v1/events/ack", {
    headers: bearer(),
  })
  assert.equal(wrongAckVerb.status, 405)
  assert.equal(wrongAckVerb.headers.get("allow"), "POST")
  await read(wrongAckVerb)
  const browser = await fetch(service.url + "/v1/events?conversationId=convo-1", {
    headers: { ...bearer(), Origin: service.url },
  })
  assert.equal(browser.status, 403)
  await read(browser)
  const badHost = await new Promise((resolve, reject) => {
    const target = new URL(service.url + "/v1/events?conversationId=convo-1")
    const request = nodeRequest({
      hostname: target.hostname, port: target.port, path: target.pathname + target.search,
      headers: { ...bearer(), Host: "malicious.example" },
    }, response => {
      response.resume()
      response.on("end", () => resolve(response.statusCode))
    })
    request.on("error", reject)
    request.end()
  })
  assert.equal(badHost, 421)
  const unrelatedQuery = await fetch(service.url + "/v1/commands?conversationId=convo-1",
    { headers: bearer() })
  assert.equal(unrelatedQuery.status, 404)
  await read(unrelatedQuery)
})

test("event callback rejection/undefined never leaks upstream secrets or confirms ACK", async t => {
  const secret = "upstream-bearer-sensitive-value"
  const good = { conversationId: "convo-1", sequence: "1", bodyHash: "sha256:" + "a".repeat(64) }
  const service = await fixture({
    async events() { throw new Error(secret) },
    async eventAck() { throw new Error(secret) },
  })
  t.after(() => service.close())
  const readResponse = await fetch(service.url + "/v1/events?conversationId=convo-1",
    { headers: bearer() })
  assert.equal(readResponse.status, 502)
  assert.deepEqual(await read(readResponse), { error: "events_unavailable" })
  const ackResponse = await fetch(service.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
    body: JSON.stringify(good),
  })
  assert.equal(ackResponse.status, 502)
  assert.deepEqual(await read(ackResponse), { error: "event_ack_unavailable" })
  const undefinedService = await fixture({ events() {}, eventAck() {} })
  t.after(() => undefinedService.close())
  const undefinedRead = await fetch(undefinedService.url + "/v1/events?conversationId=convo-1",
    { headers: bearer() })
  assert.equal(undefinedRead.status, 502)
  await read(undefinedRead)
  const undefinedAck = await fetch(undefinedService.url + "/v1/events/ack", {
    method: "POST", headers: { ...bearer(), "Content-Type": "application/json" },
    body: JSON.stringify(good),
  })
  assert.equal(undefinedAck.status, 502)
  await read(undefinedAck)
})
