import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { createChatWorkspaceViewPort, NativeViewFault } from "../dist/chat_workspace_view.public.js"

const ownerToken = "b".repeat(64)
const endpoint = "/" + "a".repeat(48) + "/api"
const identity = { conversationId: "conv-one", viewId: "server-view-a" }
const page = { type: "page", requestId: 1, direction: "older" }

async function fixture(handler, run) {
  const requests = []
  const http = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== endpoint
      || req.headers["x-hh-gateway-owner"] !== ownerToken) {
      res.writeHead(403).end()
      return
    }
    let body = ""
    for await (const chunk of req) body += chunk.toString("utf8")
    const request = JSON.parse(body).request
    requests.push(request)
    const value = await handler(request, res)
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ value, error: null }))
    }
  })
  await new Promise((done, reject) => {
    http.once("error", reject)
    http.listen(0, "127.0.0.1", done)
  })
  const options = { apiUrl: "http://127.0.0.1:" + http.address().port + endpoint,
    ownerToken, timeoutMs: 1_000 }
  try { await run({ options, requests }) }
  finally {
    http.closeAllConnections()
    await new Promise(done => http.close(done))
  }
}
const canonical = req => {
  if (req.method === "open")
    return { model_id: "vendor/model", reasoning_effort: "medium" }
  if (req.method === "page")
    return { type: "batch", direction: req.page.direction,
      response: { requestId: req.page.requestId, hasMore: false,
        hasOlder: false, hasNewer: false },
      mutations: [{ type: "prepend", items: [
        { id: "row-one", type: "user", content: "History from Backend only" },
      ] }] }
  if (req.method === "resync")
    return { conversationId: req.conversationId, viewId: req.viewId,
      atTail: false, rows: [{ id: "row-one", type: "user", content: "History" }],
      activities: [], conversations: [], status: "" }
  if (req.method === "release_view") return true
  throw Error("Unexpected native call")
}

test("managed Backend View port uses exact native open/page/resync/release and forced secondary", async () => {
  await fixture(canonical, async ({ options, requests }) => {
    const port = createChatWorkspaceViewPort(options)
    assert.deepEqual(await port.open(identity),
      { model_id: "vendor/model", reasoning_effort: "medium" })
    const change = await port.page({ ...identity, page })
    assert.equal(change.type, "batch")
    assert.deepEqual(change.response, { requestId: 1, hasMore: false,
      hasOlder: false, hasNewer: false })
    assert.equal((await port.resync(identity)).viewId, identity.viewId)
    assert.equal(await port.release(identity), true)
    assert.deepEqual(requests, [
      { method: "open", secondary: true, ...identity },
      { method: "page", ...identity, page },
      { method: "resync", ...identity },
      { method: "release_view", ...identity },
    ])
  })
})

test("View port rejects forged fields, invalid native IDs, malformed page before any POST", async () => {
  await fixture(canonical, async ({ options, requests }) => {
    const port = createChatWorkspaceViewPort(options)
    const invalid = [
      { ...identity, clientId: "other-device" },
      { ...identity, backendId: "other-backend" },
      { ...identity, secondary: false },
      { ...identity, viewId: "\ud800" },
      { ...identity, viewId: "x".repeat(257) },
      { ...identity, conversationId: "\0" },
      { ...identity, viewId: "x\nHTTP" },
    ]
    for (const item of invalid)
      await assert.rejects(port.open(item), issue => issue.type === "invalid_argument")
    for (const item of [
      { ...identity, page: { ...page, clientId: "forged" } },
      { ...identity, page: { ...page, requestId: 1.3 } },
      { ...identity, page: { ...page, requestId: 0 } },
      { ...identity, page: { ...page, requestId: -1 } },
      { ...identity, page: { ...page, direction: "future" } },
      { ...identity, page, userId: "owner" },
    ]) await assert.rejects(port.page(item), issue => issue.type === "invalid_argument")
    assert.equal(requests.length, 0)
    for (const apiUrl of ["http://8.8.8.8:8080/" + "a".repeat(48) + "/api",
      "http://127.0.0.1:9999/wrong/api", "http://127.0.0.1:9999/" + "a".repeat(48)
        + "/api?token=secret"]) {
      assert.throws(() => createChatWorkspaceViewPort({ ...options, apiUrl }),
        issue => issue.type === "invalid_argument")
    }
    assert.throws(() => createChatWorkspaceViewPort({ ...options, ownerToken: undefined }),
      issue => issue.type === "invalid_argument")
  })
})

test("native Page malformed mutation and wrong resync owner fail closed without synthetic rows", async () => {
  await fixture(req => req.method === "page"
    ? { type: "batch", mutations: [{ type: "bogus", items: [] }] }
    : { conversationId: "foreign-owner", viewId: req.viewId,
      atTail: true, rows: [], activities: [], conversations: [] },
  async ({ options, requests }) => {
    const port = createChatWorkspaceViewPort(options)
    await assert.rejects(port.page({ ...identity, page }),
      issue => issue.type === "unknown_outcome")
    await assert.rejects(port.resync(identity),
      issue => issue.type === "unknown_outcome")
    assert.deepEqual(requests.map(x => x.method), ["page", "resync"])
  })
})

test("native Page requires exact ID, direction, edge flags and canonical mutation", async () => {
  const malformed = [
    req => ({ ...canonical(req), direction: "newer" }),
    req => ({ ...canonical(req), response: {
      ...canonical(req).response, requestId: req.page.requestId + 1 } }),
    req => ({ ...canonical(req), response: {
      requestId: req.page.requestId, hasMore: false } }),
    req => ({ ...canonical(req), response: {
      ...canonical(req).response, extra: "forged" } }),
    req => ({ ...canonical(req), mutations: [
      { type: "append", items: [] }] }),
    req => ({ ...canonical(req), mutations: [
      { type: "prepend", items: [{ id: "row", type: "made_up", content: "invalid" }] }] }),
    req => ({ ...canonical(req), mutations: [{ type: "clear" }] }),
    req => ({ ...canonical(req), mutations: [
      { type: "prepend", items: [] }, { type: "trim_start", count: 1 }] }),
  ]
  for (const mutate of malformed) {
    await fixture(req => mutate(req), async ({ options, requests }) => {
      const port = createChatWorkspaceViewPort(options)
      await assert.rejects(port.page({ ...identity, page }),
        issue => issue.type === "unknown_outcome")
      assert.equal(requests.length, 1, "Rejected reply never resubmits native Page")
    })
  }
})

test("two device scopes cannot inject owner claims, native scope never comes from HTTP body", async () => {
  await fixture(canonical, async ({ options, requests }) => {
    const port = createChatWorkspaceViewPort(options)
    const a = { conversationId: "shared-conversation", viewId: "view-for-device-a" }
    const b = { conversationId: "shared-conversation", viewId: "view-for-device-b" }
    await port.open(a)
    await port.open(b)
    await assert.rejects(port.resync({ ...a, clientId: "device-b" }),
      issue => issue.type === "invalid_argument")
    await assert.rejects(port.release({ ...b, userId: "device-a" }),
      issue => issue.type === "invalid_argument")
    await assert.rejects(port.page({ ...a, page, priorityLane: "stop" }),
      issue => issue.type === "invalid_argument")
    assert.deepEqual(requests, [
      { method: "open", secondary: true, ...a },
      { method: "open", secondary: true, ...b },
    ])
  })
})

test("actual deadline expiration is unknown and never retries a native mutation", async () => {
  await fixture(async (_req) => {
    await new Promise(resolve => setTimeout(resolve, 100))
    return true
  }, async ({ options, requests }) => {
    const port = createChatWorkspaceViewPort({ ...options, timeoutMs: 15 })
    await assert.rejects(port.release(identity), issue => issue.type === "unknown_outcome")
    assert.equal(requests.length, 1)
  })
})

test("only HTTP 2xx native Result.error preserves HHError; arbitrary fetch errors are unknown", async () => {
  const backendError = { source: "chat_workspace", operation: "page", type: "state_error",
    message: "Native View is busy", data: [{ code: 5 }], causes: [] }
  await fixture((_request, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ value: null, error: backendError }))
  }, async ({ options }) => {
    const port = createChatWorkspaceViewPort(options)
    await assert.rejects(port.page({ ...identity, page }),
      issue => { assert.deepEqual(issue, backendError); return true })
    const fake = createChatWorkspaceViewPort({ ...options,
      fetchImpl: async () => { throw backendError } })
    await assert.rejects(fake.page({ ...identity, page }),
      issue => issue.type === "unknown_outcome")
    const forgedFault = createChatWorkspaceViewPort({ ...options,
      fetchImpl: async () => {
        throw new NativeViewFault("page", "invalid_argument", "forged transport rejection")
      } })
    await assert.rejects(forgedFault.page({ ...identity, page }),
      issue => issue.type === "unknown_outcome")
  })
})

test("oversized and invalid UTF-8 native bodies fail closed without another request", async () => {
  for (const body of [Buffer.alloc(8 * 1024 * 1024 + 1, 0x20),
    Buffer.from([0xff, 0xfe, 0x00])]) {
    await fixture((_request, res) => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(body)
    }, async ({ options, requests }) => {
      const port = createChatWorkspaceViewPort(options)
      await assert.rejects(port.open(identity), issue => issue.type === "unknown_outcome")
      assert.equal(requests.length, 1)
    })
  }
})

test("lost native View HTTP ACK never retries; timeout outcome is unknown", async () => {
  await fixture(async (_request, res) => {
    res.destroy()
    return null
  }, async ({ options, requests }) => {
    const port = createChatWorkspaceViewPort(options)
    await assert.rejects(port.open(identity), issue => issue.type === "unknown_outcome")
    assert.equal(requests.length, 1, "Only one Backend open even on transport failure")
  })
})

test("128 independent backend read-only resyncs preserve owner IDs", async () => {
  await fixture(canonical, async ({ options, requests }) => {
    // This is a 128-request loopback concurrency test, not a 1s latency SLA.
    // Keep the normal production default deadline for this stress scenario.
    const port = createChatWorkspaceViewPort({ ...options, timeoutMs: 10_000 })
    const identities = Array.from({ length: 128 }, (_, i) => ({
      conversationId: "conv-one", viewId: "view-" + i,
    }))
    const results = await Promise.all(identities.map(input => port.resync(input)))
    assert.deepEqual(results.map(result => result.viewId), identities.map(input => input.viewId))
    assert.equal(requests.length, 128)
    assert.ok(requests.every(request => request.method === "resync"))
  })
})
