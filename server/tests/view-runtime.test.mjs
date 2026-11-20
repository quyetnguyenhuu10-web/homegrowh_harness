import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openViewCommandTransport } from "@hh/harness-gateway/view-command"
import { openGatewayTransport } from "@hh/harness-gateway"
import { openPriorityGatewayRuntime } from "@hh/harness-gateway/priority-runtime"
import { openServerApp } from "../dist/app.public.js"
import { openServerViewRuntime } from "../dist/view_runtime.public.js"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"

const ownerToken = "f".repeat(64)
const apiPath = "/" + "a".repeat(48) + "/api"
const desktop = { userId: "owner", clientId: "desktop" }
const mobile = { userId: "owner", clientId: "mobile" }
const page = { type: "page", requestId: 12, direction: "older" }

function reply(request) {
  if (request.method === "open")
    return { model_id: "gpt/model", reasoning_effort: "medium" }
  if (request.method === "page")
    return { type: "batch", direction: request.page.direction,
      mutations: [{ type: "prepend", items: [{
        id: "history-1", type: "user", content: "Canonical older history",
      }] }], response: { requestId: request.page.requestId,
        hasMore: false, hasOlder: false, hasNewer: true } }
  if (request.method === "resync")
    return { conversationId: request.conversationId, viewId: request.viewId,
      atTail: false, rows: [{ id: "history-1", type: "user", content: "Canonical older history" }],
      activities: [], conversations: [], status: "" }
  if (request.method === "release_view") return true
  throw Error("Unexpected native method")
}

async function fixture(run, handle = reply) {
  const dir = mkdtempSync(join(tmpdir(), "hh-server-view-"))
  const calls = []
  const backend = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== apiPath
      || req.headers["x-hh-gateway-owner"] !== ownerToken)
      return res.writeHead(403).end()
    let body = ""
    for await (const chunk of req) body += chunk.toString("utf8")
    const request = JSON.parse(body).request
    calls.push(request)
    const value = await handle(request, res)
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ value, error: null }))
    }
  })
  await new Promise((resolve, reject) => {
    backend.once("error", reject)
    backend.listen(0, "127.0.0.1", resolve)
  })
  const options = {
    dbFile: join(dir, "server.sqlite"),
    backends: [{ backendId: "backend-1", apiUrl: "http://127.0.0.1:"
      + backend.address().port + apiPath, ownerToken, timeoutMs: 900 }],
    users: [{ userId: "owner", clientIds: ["desktop", "mobile"],
      conversations: [{ conversationId: "conv-1", backendId: "backend-1" }] }],
  }
  try { await run({ options, calls, dir }) }
  finally {
    backend.closeAllConnections()
    await new Promise(done => backend.close(done))
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}

test("Server View ID belongs to exactly one device; native paging remains canonical", async () => {
  await fixture(async ({ options, calls }) => {
    const views = openServerViewRuntime(options)
    try {
      const first = await views.open(desktop, { conversationId: "conv-1" })
      const second = await views.open(mobile, { conversationId: "conv-1" })
      assert.notEqual(first.viewId, second.viewId)
      assert.ok(first.viewId.startsWith("view-"))
      assert.equal(first.selection.model_id, "gpt/model")
      assert.deepEqual(calls.slice(0, 2), [
        { method: "open", secondary: true, conversationId: "conv-1", viewId: first.viewId },
        { method: "open", secondary: true, conversationId: "conv-1", viewId: second.viewId },
      ])
      assert.deepEqual(views.viewOwner({
        backendId: "backend-1", conversationId: "conv-1", viewId: first.viewId,
      }), desktop)
      assert.deepEqual(views.viewOwner({
        backendId: "backend-1", conversationId: "conv-1", viewId: second.viewId,
      }), mobile)
      assert.equal(views.viewOwner({
        backendId: "backend-1", conversationId: "conv-other", viewId: first.viewId,
      }), null)
      for (const bad of [mobile, { userId: "other-user", clientId: "desktop" }]) {
        await assert.rejects(views.resync(bad, {
          conversationId: "conv-1", viewId: first.viewId,
        }), issue => issue.type === "permission_denied")
        await assert.rejects(views.page(bad, {
          conversationId: "conv-1", viewId: first.viewId, page,
        }), issue => issue.type === "permission_denied")
        await assert.rejects(views.release(bad, {
          conversationId: "conv-1", viewId: first.viewId,
        }), issue => issue.type === "permission_denied")
      }
      assert.equal(calls.length, 2, "Cross-device ID never touches native Backend")
      assert.equal((await views.page(desktop, {
        conversationId: "conv-1", viewId: first.viewId, page,
      })).response.requestId, 12)
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId: first.viewId, page,
      }), error => error.type === "lifecycle_conflict",
      "Even an already completed page request ID may never mutate the native viewport twice")
      assert.equal(calls.filter(call => call.method === "page").length, 1)
      assert.equal((await views.resync(mobile, {
        conversationId: "conv-1", viewId: second.viewId,
      })).viewId, second.viewId)
      assert.deepEqual(await views.release(desktop, {
        conversationId: "conv-1", viewId: first.viewId,
      }), { revoked: true, nativeCleanup: "applied" })
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId: first.viewId,
      }).lifecycle, "released")
      assert.deepEqual(await views.release(desktop, {
        conversationId: "conv-1", viewId: first.viewId,
      }), { revoked: true, nativeCleanup: "unknown" })
      assert.equal(calls.filter(call => call.method === "release_view").length, 1)
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId: first.viewId, page,
      }), issue => issue.type === "view_unavailable")
    } finally { views.close() }
  })
})

test("View lease persists across Server restart; lookup does not redispatch native open", async () => {
  await fixture(async ({ options, calls }) => {
    let views = openServerViewRuntime(options)
    const first = await views.open(mobile, { conversationId: "conv-1" })
    views.close()
    views = openServerViewRuntime(options)
    try {
      assert.equal(views.lookup(mobile, {
        conversationId: "conv-1", viewId: first.viewId,
      }).lifecycle, "opened")
      assert.equal((await views.resync(mobile, {
        conversationId: "conv-1", viewId: first.viewId,
      })).viewId, first.viewId)
      assert.equal(calls.filter(call => call.method === "open").length, 1)
      await assert.rejects(views.resync(desktop, {
        conversationId: "conv-1", viewId: first.viewId,
      }), issue => issue.type === "permission_denied")
    } finally { views.close() }
  })
})

test("Unknown native open ACK leaves immutable claimed View but does not replay", async () => {
  await fixture(async ({ options, calls }) => {
    let views = openServerViewRuntime(options)
    let viewId
    try {
      await assert.rejects(views.open(desktop, { conversationId: "conv-1" }),
        issue => issue.type === "unknown_outcome")
      viewId = calls[0].viewId
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId,
      }).lifecycle, "claimed")
    } finally { views.close() }
    views = openServerViewRuntime(options)
    try {
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId,
      }).lifecycle, "claimed")
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId, page,
      }), issue => issue.type === "view_unavailable")
      assert.equal(calls.length, 1, "No native resend on SQLite reopen")
    } finally { views.close() }
  }, async (request, res) => {
    if (request.method === "open") { res.destroy(); return null }
    return reply(request)
  })
})

test("Private HTTP View lifecycle derives device from Bearer and forbids forged or foreign IDs", async () => {
  await fixture(async ({ options, calls }) => {
    const views = openServerViewRuntime(options)
    const primaryToken = "owner-" + "x".repeat(48)
    const phoneToken = "phone-" + "y".repeat(48)
    const http = await startPrivateGatewayHttp({
      port: 0,
      authenticate: token => token === primaryToken ? desktop
        : token === phoneToken ? mobile : null,
      submit: async () => ({ status: "unused" }),
      views: {
        open: (principal, input) => views.open(principal, input),
        page: (principal, input) => views.page(principal, input),
        resync: (principal, input) => views.resync(principal, input),
        release: (principal, input) => views.release(principal, input),
      },
    })
    async function request(path, method, value, token = primaryToken) {
      return fetch(new URL(path, http.url), {
        method, headers: {
          Authorization: "Bearer " + token,
          ...(value === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      })
    }
    try {
      assert.equal((await request("/v1/views", "POST", {
        conversationId: "conv-1",
      }, "fake")).status, 401)
      assert.equal((await request("/v1/views", "POST", {
        conversationId: "conv-1", viewId: "forged",
      })).status, 400)
      const created = await request("/v1/views", "POST", { conversationId: "conv-1" })
      assert.equal(created.status, 201)
      const { viewId } = await created.json()
      assert.ok(viewId.startsWith("view-"))
      const resyncPath = "/v1/views/" + viewId + "/resync?conversationId=conv-1"
      assert.equal((await request(resyncPath, "GET", undefined, phoneToken)).status, 404)
      const synced = await request(resyncPath, "GET", undefined)
      assert.equal(synced.status, 200)
      assert.equal((await synced.json()).viewId, viewId)
      assert.equal((await request("/v1/views/" + viewId + "/page", "POST",
        { conversationId: "conv-1", page }, phoneToken)).status, 404)
      assert.equal((await request("/v1/views/" + viewId + "/page", "POST",
        { conversationId: "conv-1", page: { ...page, priorityLane: "stop" } })).status, 400)
      const result = await request("/v1/views/" + viewId + "/page", "POST",
        { conversationId: "conv-1", page })
      assert.equal(result.status, 200)
      assert.equal((await result.json()).type, "batch")
      assert.equal((await request("/v1/views/" + viewId, "DELETE",
        { conversationId: "conv-1" }, phoneToken)).status, 404)
      const revoked = await request("/v1/views/" + viewId, "DELETE", {
        conversationId: "conv-1",
      })
      assert.equal(revoked.status, 200)
      assert.equal((await revoked.json()).revoked, true)
      assert.equal((await request(resyncPath, "GET", undefined)).status, 409)
      assert.equal(calls.filter(call => call.method === "open").length, 1)
    } finally {
      await http.close()
      views.close()
    }
  })
})

test("release intent is durable before lost Backend ACK and cannot be retried", async () => {
  await fixture(async ({ options, calls }) => {
    const views = openServerViewRuntime(options)
    try {
      const { viewId } = await views.open(desktop, { conversationId: "conv-1" })
      await assert.rejects(views.release(desktop, { conversationId: "conv-1", viewId }),
        issue => issue.type === "unknown_outcome")
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId,
      }).lifecycle, "released")
      assert.deepEqual(await views.release(desktop, {
        conversationId: "conv-1", viewId,
      }), { revoked: true, nativeCleanup: "unknown" })
      assert.equal(calls.filter(call => call.method === "release_view").length, 1)
    } finally { views.close() }
  }, async (request, res) => {
    if (request.method === "release_view") { res.destroy(); return null }
    return reply(request)
  })
})

test("Native Page lost ACK freezes durable paging across restart and different request IDs", async () => {
  await fixture(async ({ options, calls }) => {
    let views = openServerViewRuntime(options)
    const scope = await views.open(desktop, { conversationId: "conv-1" })
    try {
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId: scope.viewId, page,
      }), issue => issue.type === "unknown_outcome")
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId: scope.viewId,
      }).lifecycle, "paging")
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId: scope.viewId,
        page: { ...page, requestId: 13 },
      }), issue => issue.type === "view_unavailable")
      assert.equal(calls.filter(call => call.method === "page").length, 1)
    } finally { views.close() }
    views = openServerViewRuntime(options)
    try {
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId: scope.viewId,
      }).lifecycle, "paging")
      assert.equal((await views.resync(desktop, {
        conversationId: "conv-1", viewId: scope.viewId,
      })).viewId, scope.viewId,
      "Resync is read-only diagnostic and never clears an uncertain Page")
      for (const candidate of [page, { ...page, requestId: 1000,
        direction: "newer" }]) {
        await assert.rejects(views.page(desktop, {
          conversationId: "conv-1", viewId: scope.viewId, page: candidate,
        }), issue => issue.type === "view_unavailable")
      }
      assert.equal(calls.filter(call => call.method === "page").length, 1)
      await views.release(desktop, { conversationId: "conv-1", viewId: scope.viewId })
      const replacement = await views.open(desktop, { conversationId: "conv-1" })
      assert.notEqual(replacement.viewId, scope.viewId)
      assert.equal((await views.page(desktop, {
        conversationId: "conv-1", viewId: replacement.viewId,
        page: { ...page, requestId: 14 },
      })).type, "batch")
    } finally { views.close() }
  }, async (request, response) => {
    if (request.method === "page" && request.page.requestId === 12) {
      response.destroy()
      return null
    }
    return reply(request)
  })
})

test("Malformed or uncorrelated Native Page response cannot clear immutable paging fence", async () => {
  await fixture(async ({ options, calls }) => {
    const views = openServerViewRuntime(options)
    try {
      const { viewId } = await views.open(mobile, { conversationId: "conv-1" })
      await assert.rejects(views.page(mobile, {
        conversationId: "conv-1", viewId, page,
      }), issue => issue.type === "unknown_outcome")
      assert.equal(views.lookup(mobile, {
        conversationId: "conv-1", viewId,
      }).lifecycle, "paging")
      await assert.rejects(views.page(mobile, {
        conversationId: "conv-1", viewId, page: { ...page, requestId: 13 },
      }), issue => issue.type === "view_unavailable")
      assert.equal(calls.filter(x => x.method === "page").length, 1)
    } finally { views.close() }
  }, async request => request.method === "page"
    ? { ...reply(request),
      response: { ...reply(request).response, requestId: 999 } }
    : reply(request))
})

test("Server-derived P3 route and four Gateway hops use the same authorized Native Page ledger", async () => {
  await fixture(async ({ options, calls, dir }) => {
    const app = openServerApp({ ...options, streamEpoch: "server-epoch" })
    const views = openServerViewRuntime(options)
    const gateway = openViewCommandTransport({
      dbFile: join(dir, "view-gateway.sqlite"),
      viewPage: input => views.pageFromGateway(input),
    })
    try {
      const first = await views.openForGateway(desktop, { conversationId: "conv-1" })
      const phone = await views.open(mobile, { conversationId: "conv-1" })
      const route = app.viewRoute(desktop, "conv-1")
      assert.deepEqual(route, {
        userId: "owner", clientId: "desktop", conversationId: "conv-1",
        backendId: "backend-1", streamEpoch: "server-epoch", priorityLane: "start",
      })
      assert.throws(() => app.viewRoute({ userId: "owner", clientId: "unlisted" }, "conv-1"),
        issue => issue.type === "permission_denied")
      assert.throws(() => app.viewRoute(desktop, "foreign-conversation"),
        issue => issue.type === "permission_denied")
      const packet = gateway.publishClientPage(route, "client-page-1", {
        method: "view_page", conversationId: "conv-1", viewId: first.viewId,
        pageRequestId: 12, direction: "older",
      })
      const forwarded = await gateway.receiveClientPage(route, packet)
      assert.equal(forwarded.settled[0].state, "applied")
      const requestId = JSON.parse(forwarded.settled[0].resultJson).requestId
      const backend = gateway.outgoingReceipt(route, "gateway_to_backend", requestId)
      const backendCall = backend.body
      for (const forged of [
        { ...backendCall, clientId: "mobile" },
        { ...backendCall, backendId: "foreign-backend" },
        { ...backendCall, viewId: phone.viewId },
        { ...backendCall, requestId: "forged-id" },
        { ...backendCall, extra: "forged" },
      ]) {
        // The Gateway callback does not accept external route metadata or
        // another device's persisted View. No Native page can be attempted.
        const candidate = { userId: route.userId, backendId: route.backendId,
          clientId: route.clientId, conversationId: route.conversationId,
          viewId: backendCall.viewId, requestId: backendCall.requestId,
          pageRequestId: backendCall.pageRequestId, direction: backendCall.direction,
          ...forged }
        delete candidate.method
        delete candidate.clientMessageId
        await assert.rejects(views.pageFromGateway(candidate),
          issue => ["permission_denied", "invalid_argument"].includes(issue.type))
      }
      assert.equal(calls.filter(call => call.method === "page").length, 0)
      const applied = await gateway.receiveBackendPage(route, backend)
      assert.equal(applied.settled[0].state, "applied")
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId: first.viewId,
      }).lifecycle, "opened")
      const receipt = gateway.publishVerifiedPageReceipt(route, requestId)
      await gateway.receiveBackendReceipt(route, receipt)
      const delivered = []
      const downstream = gateway.replayOutgoing(route, "gateway_to_app", "0").events
      assert.equal(downstream.length, 1)
      await gateway.receiveClientReceipt(route, downstream[0], value => delivered.push(value))
      assert.deepEqual(delivered, [{ type: "view_page_receipt", requestId,
        conversationId: "conv-1", clientId: "desktop", viewId: first.viewId,
        pageRequestId: 12, direction: "older" }])
      assert.equal(gateway.replayOutgoing(app.viewRoute(mobile, "conv-1"),
        "gateway_to_app", "0").events.length, 0)
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId: first.viewId, page,
      }), issue => issue.type === "delivery_mode_conflict")
      assert.equal(calls.filter(call => call.method === "page").length, 1)
    } finally { gateway.close(); views.close(); app.close() }
  })
})

test("Gateway→Server lost Native Page ACK freezes both journals after SQLite reopen", async () => {
  await fixture(async ({ options, calls, dir }) => {
    const dbFile = join(dir, "view-gateway.sqlite")
    let app = openServerApp({ ...options, streamEpoch: "server-epoch" })
    let views = openServerViewRuntime(options)
    let gateway = openViewCommandTransport({
      dbFile, viewPage: input => views.pageFromGateway(input),
    })
    const first = await views.openForGateway(desktop, { conversationId: "conv-1" })
    const route = app.viewRoute(desktop, "conv-1")
    const packet = gateway.publishClientPage(route, "lost-native-ack", {
      method: "view_page", conversationId: "conv-1", viewId: first.viewId,
      pageRequestId: 12, direction: "older",
    })
    const forwarded = await gateway.receiveClientPage(route, packet)
    const requestId = JSON.parse(forwarded.settled[0].resultJson).requestId
    const backend = gateway.outgoingReceipt(route, "gateway_to_backend", requestId)
    try {
      await assert.rejects(gateway.receiveBackendPage(route, backend),
        issue => issue.type === "unknown_outcome")
      assert.equal(gateway.incomingReceipt(route, "gateway_to_backend", requestId).state,
        "processing")
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId: first.viewId,
      }).lifecycle, "paging")
    } finally { gateway.close(); views.close(); app.close() }
    app = openServerApp({ ...options, streamEpoch: "server-epoch" })
    views = openServerViewRuntime(options)
    gateway = openViewCommandTransport({ dbFile,
      viewPage: input => views.pageFromGateway(input) })
    try {
      const recovery = await gateway.receiveBackendPage(app.viewRoute(desktop, "conv-1"), backend)
      assert.equal(recovery.unresolved.state, "processing")
      assert.equal(recovery.settled.length, 0)
      assert.equal(gateway.replayOutgoing(route, "backend_to_gateway", "0").events.length, 0)
      assert.throws(() => gateway.publishVerifiedPageReceipt(route, requestId),
        issue => issue.type === "missing_backend_proof")
      await assert.rejects(views.pageFromGateway({
        userId: "owner", clientId: "desktop", backendId: "backend-1",
        conversationId: "conv-1", viewId: first.viewId,
        requestId: "view-request:" + "a".repeat(64),
        pageRequestId: 13, direction: "newer",
      }), issue => issue.type === "view_unavailable")
      assert.equal(calls.filter(call => call.method === "page").length, 1)
    } finally { gateway.close(); views.close(); app.close() }
  }, async (request, response) => {
    if (request.method === "page") { response.destroy(); return null }
    return reply(request)
  })
})

test("Gateway and legacy Page delivery modes are immutable across SQLite reopen", async () => {
  await fixture(async ({ options, calls }) => {
    let views = openServerViewRuntime(options)
    const legacy = await views.open(desktop, { conversationId: "conv-1" })
    const gateway = await views.openForGateway(desktop, { conversationId: "conv-1" })
    const gatewayRequest = {
      userId: "owner", backendId: "backend-1", clientId: "desktop",
      conversationId: "conv-1", viewId: gateway.viewId,
      requestId: "view-request:" + "a".repeat(64),
      pageRequestId: 41, direction: "older",
    }
    try {
      await assert.rejects(views.pageFromGateway({ ...gatewayRequest, viewId: legacy.viewId }),
        issue => issue.type === "delivery_mode_conflict")
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId: gateway.viewId, page,
      }), issue => issue.type === "delivery_mode_conflict")
      await assert.rejects(views.pageFromGateway({ ...gatewayRequest, clientId: "mobile" }),
        issue => issue.type === "permission_denied")
      assert.equal(calls.filter(call => call.method === "page").length, 0)
    } finally { views.close() }
    views = openServerViewRuntime(options)
    try {
      await assert.rejects(views.pageFromGateway({ ...gatewayRequest, viewId: legacy.viewId }),
        issue => issue.type === "delivery_mode_conflict")
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId: gateway.viewId, page,
      }), issue => issue.type === "delivery_mode_conflict")
      assert.equal((await views.page(desktop, {
        conversationId: "conv-1", viewId: legacy.viewId, page,
      })).type, "batch")
      assert.equal((await views.pageFromGateway(gatewayRequest)).status, "applied")
      assert.equal(calls.filter(call => call.method === "page").length, 2)
    } finally { views.close() }
  })
})

test("Gateway View mode survives lost Native open ACK and never grants legacy Page rights", async () => {
  await fixture(async ({ options, calls }) => {
    let views = openServerViewRuntime(options)
    let viewId
    try {
      await assert.rejects(views.openForGateway(desktop, { conversationId: "conv-1" }),
        issue => issue.type === "unknown_outcome")
      viewId = calls[0].viewId
      assert.match(viewId, /^view-[0-9a-f]{8}-[0-9a-f]{4}-8/)
      assert.equal(views.lookup(desktop, { conversationId: "conv-1", viewId }).lifecycle,
        "claimed")
    } finally { views.close() }
    views = openServerViewRuntime(options)
    try {
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId, page,
      }), issue => issue.type === "delivery_mode_conflict")
      await assert.rejects(views.pageFromGateway({
        userId: "owner", backendId: "backend-1", clientId: "desktop",
        conversationId: "conv-1", viewId,
        requestId: "view-request:" + "b".repeat(64),
        pageRequestId: 21, direction: "older",
      }), issue => issue.type === "view_unavailable")
      assert.equal(calls.length, 1, "Gateway open never retries a lost ACK after restart")
    } finally { views.close() }
  }, async (request, response) => {
    if (request.method === "open") { response.destroy(); return null }
    return reply(request)
  })
})

test("Two Gateway Views on one conversation keep device ownership and mode after restart", async () => {
  await fixture(async ({ options, calls }) => {
    let views = openServerViewRuntime(options)
    const first = await views.openForGateway(desktop, { conversationId: "conv-1" })
    const second = await views.openForGateway(mobile, { conversationId: "conv-1" })
    assert.notEqual(first.viewId, second.viewId)
    for (const scope of [first, second])
      assert.match(scope.viewId,
        /^view-[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    views.close()
    views = openServerViewRuntime(options)
    try {
      for (const [principal, mine, foreign] of [
        [desktop, first.viewId, second.viewId],
        [mobile, second.viewId, first.viewId],
      ]) {
        await assert.rejects(views.page(principal, {
          conversationId: "conv-1", viewId: mine, page,
        }), issue => issue.type === "delivery_mode_conflict")
        await assert.rejects(views.pageFromGateway({
          userId: principal.userId, clientId: principal.clientId,
          backendId: "backend-1", conversationId: "conv-1", viewId: foreign,
          requestId: "view-request:" + "c".repeat(64),
          pageRequestId: 23, direction: "older",
        }), issue => issue.type === "permission_denied")
      }
      assert.equal(calls.filter(call => call.method === "page").length, 0)
    } finally { views.close() }
  })
})

test("Missing Gateway mode row after storage corruption cannot downgrade a View to legacy", async () => {
  await fixture(async ({ options, calls }) => {
    let views = openServerViewRuntime(options)
    const { viewId } = await views.openForGateway(desktop, { conversationId: "conv-1" })
    views.close()
    const db = new DatabaseSync(options.dbFile + ".view-ids.sqlite")
    try {
      db.prepare("DELETE FROM server_view_delivery_modes WHERE backend_id=? AND view_id=?")
        .run("backend-1", viewId)
    } finally { db.close() }
    views = openServerViewRuntime(options)
    try {
      await assert.rejects(views.page(desktop, {
        conversationId: "conv-1", viewId, page,
      }), issue => issue.type === "schema_mismatch")
      await assert.rejects(views.pageFromGateway({
        userId: "owner", clientId: "desktop", backendId: "backend-1",
        conversationId: "conv-1", viewId,
        requestId: "view-request:" + "d".repeat(64),
        pageRequestId: 25, direction: "older",
      }), issue => issue.type === "schema_mismatch")
      assert.equal(calls.filter(call => call.method === "page").length, 0)
    } finally { views.close() }
  })
})

test("ONE Server scheduler dispatches Stop P0 before two device-owned Gateway Pages P3 in both request hops", async () => {
  await fixture(async ({ options, calls, dir }) => {
    const received = []
    const views = openServerViewRuntime(options)
    const viewTransport = openViewCommandTransport({
      dbFile: join(dir, "unified-view.sqlite"),
      viewPage: input => views.pageFromGateway(input),
    })
    const app = openServerApp({ ...options, streamEpoch: "shared-epoch",
      viewTransport,
      authorizeViewPage: (principal, query) => views.authorizeGatewayPage(principal, query),
      applyClientViewReceipt: (principal, receipt) => received.push({ principal, receipt }),
    })
    try {
      const first = await views.openForGateway(desktop, { conversationId: "conv-1" })
      const second = await views.openForGateway(mobile, { conversationId: "conv-1" })
      const command = viewId => ({ method: "view_page", conversationId: "conv-1",
        viewId, pageRequestId: 12, direction: "older" })
      const desktopPage = app.submitViewPage(desktop, {
        requestId: "desktop-page", command: command(first.viewId),
      })
      const mobilePage = app.submitViewPage(mobile, {
        requestId: "mobile-page", command: command(second.viewId),
      })
      assert.equal(desktopPage.priority, "P3")
      assert.equal(mobilePage.priority, "P3")
      assert.notEqual(desktopPage.streamId, mobilePage.streamId)
      for (const invalid of [
        [desktop, second.viewId], [mobile, first.viewId],
      ]) {
        assert.throws(() => app.submitViewPage(invalid[0], {
          requestId: "foreign-view", command: command(invalid[1]),
        }), issue => issue.type === "permission_denied")
      }
      assert.throws(() => app.submitViewPage(desktop, {
        requestId: "wrong-body", command: { ...command(first.viewId),
          backendId: "forged", priorityLane: "stop" },
      }), issue => issue.type === "invalid_argument")
      const queued = app.submit(desktop, {
        requestId: "stop-after-view", command: { method: "cancel", conversationId: "conv-1" },
      })
      assert.equal(queued.priority, "P0")
      const ingress = []
      for (;;) {
        const next = await app.dispatchOne("app_to_gateway")
        if (!next) break
        ingress.push(next.claim.priority)
      }
      assert.deepEqual(ingress, ["P0", "P3", "P3"])
      const backend = []
      for (;;) {
        const next = await app.dispatchOne("gateway_to_backend")
        if (!next) break
        backend.push(next.claim.priority)
      }
      assert.deepEqual(backend, ["P0", "P3", "P3"])
      const relays = []
      for (;;) {
        const next = await app.dispatchOne("backend_to_gateway")
        if (!next) break
        relays.push(next.claim.priority)
      }
      assert.deepEqual(relays, ["P3", "P3"])
      const delivers = []
      for (;;) {
        const next = await app.dispatchOne("gateway_to_app")
        if (!next) break
        delivers.push(next.claim.priority)
      }
      assert.deepEqual(delivers, ["P3", "P3"])
      assert.deepEqual(received.map(value => value.principal.clientId).sort(),
        ["desktop", "mobile"])
      assert.deepEqual(new Set(received.map(value => value.receipt.viewId)),
        new Set([first.viewId, second.viewId]))
      assert.equal(calls.filter(call => call.method === "cancel").length, 1)
      assert.equal(calls.filter(call => call.method === "page").length, 2)
      // Durable duplicate is a read-only receipt, never a second Native Page.
      assert.equal(app.submitViewPage(desktop, {
        requestId: "desktop-page", command: command(first.viewId),
      }).status, "existing")
      assert.throws(() => app.submitViewPage(desktop, {
        requestId: "desktop-page", command: { ...command(first.viewId), direction: "newer" },
      }), issue => issue.type === "duplicate_identity")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(calls.filter(call => call.method === "page").length, 2)
    } finally { app.close(); views.close() }
  }, async request => request.method === "cancel"
    ? { accepted: true, sendId: "send-1" } : reply(request))
})

test("ServerApp unified scheduler keeps lost Native Page ACK unresolved and never re-admits after restart", async () => {
  await fixture(async ({ options, calls, dir }) => {
    const journal = join(dir, "unified-lost-ack.sqlite")
    const request = (viewId, requestId = "original-page") => ({
      requestId,
      command: { method: "view_page", conversationId: "conv-1",
        viewId, pageRequestId: 101, direction: "older" },
    })
    const open = views => openServerApp({ ...options, streamEpoch: "shared-epoch",
      viewTransport: openViewCommandTransport({ dbFile: journal,
        viewPage: input => views.pageFromGateway(input) }),
      authorizeViewPage: (principal, query) => views.authorizeGatewayPage(principal, query),
      applyClientViewReceipt: () => assert.fail("No View receipt without Native ACK"),
    })
    let views = openServerViewRuntime(options)
    let app = open(views)
    const { viewId } = await views.openForGateway(desktop, { conversationId: "conv-1" })
    const original = request(viewId)
    try {
      assert.equal(app.submitViewPage(desktop, original).status, "queued")
      assert.equal((await app.dispatchOne("app_to_gateway")).claim.priority, "P3")
      await assert.rejects(app.dispatchOne("gateway_to_backend"),
        issue => issue.type === "unknown_outcome")
      assert.equal(views.lookup(desktop, {
        conversationId: "conv-1", viewId,
      }).lifecycle, "paging")
      assert.equal(calls.filter(call => call.method === "page").length, 1)
    } finally {
      assert.throws(() => app.close(), issue => issue.type === "pending_handoff")
      views.close()
    }
    views = openServerViewRuntime(options)
    app = open(views)
    try {
      assert.equal(app.submitViewPage(desktop, original).status, "existing")
      assert.throws(() => app.submitViewPage(desktop, {
        ...original, command: { ...original.command, direction: "newer" },
      }), issue => issue.type === "duplicate_identity")
      assert.throws(() => app.submitViewPage(desktop, request(viewId, "fresh-page")),
        issue => issue.type === "view_unavailable")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(calls.filter(call => call.method === "page").length, 1)
    } finally { app.close(); views.close() }
  }, async (request, response) => {
    if (request.method === "page") { response.destroy(); return null }
    return reply(request)
  })
})

test("Server View Native callback and one Gateway arbiter deliver Stop P0 before View P3 in both return hops", async () => {
  await fixture(async ({ options, calls, dir }) => {
    const views = openServerViewRuntime(options)
    const scope = await views.openForGateway(desktop, { conversationId: "conv-1" })
    const route = { userId: "owner", clientId: "desktop", backendId: "backend-1",
      conversationId: "conv-1", streamEpoch: "return-epoch" }
    const stopRoute = { ...route, priorityLane: "stop" }
    const viewRoute = { ...route, priorityLane: "start" }
    const sessionTransport = openGatewayTransport({
      dbFile: join(dir, "return-session.sqlite"),
      backend: {
        async editDraft(input) { return { status: "applied", text: input.text } },
        async cancel() { return { accepted: true, sendId: "send-1" } },
        async pause() { return { accepted: true, sendId: "send-1" } },
      },
    })
    const viewTransport = openViewCommandTransport({
      dbFile: join(dir, "return-view.sqlite"),
      viewPage: input => views.pageFromGateway(input),
    })
    const received = []
    const scheduler = openPriorityGatewayRuntime({
      transport: sessionTransport, viewTransport,
      applyClientEvent: (recipient, event) => received.push({
        clientId: recipient.clientId, type: "session", event,
      }),
      applyClientViewReceipt: (recipient, receipt) => received.push({
        clientId: recipient.clientId, type: "view", receipt,
      }),
    })
    try {
      scheduler.submitClientViewPage(viewRoute, "return-page", {
        method: "view_page", conversationId: "conv-1",
        viewId: scope.viewId, pageRequestId: 33, direction: "older",
      })
      scheduler.submitClientCommand(route, "return-stop", {
        method: "cancel", conversationId: "conv-1",
      })
      for (const direction of ["app_to_gateway", "gateway_to_backend"]) {
        assert.equal((await scheduler.dispatchOne(direction)).claim.priority, "P0")
        assert.equal((await scheduler.dispatchOne(direction)).claim.priority, "P3")
      }
      const stop = sessionTransport.replayOutgoing(stopRoute,
        "gateway_to_backend", "0").events[0]
      assert.ok(stop, "Stop native request ID is durably correlated")
      scheduler.publishAuthoritativeEvent(stopRoute, "real-stop-source", {
        type: "session_state", state: "finalized",
        requestId: stop.messageId, sendId: "send-1",
      }, [stopRoute])
      for (const direction of ["backend_to_gateway", "gateway_to_app"]) {
        assert.equal((await scheduler.dispatchOne(direction)).claim.priority, "P0")
        assert.equal((await scheduler.dispatchOne(direction)).claim.priority, "P3")
      }
      assert.deepEqual(received.map(value => value.type), ["session", "view"])
      assert.deepEqual(received.map(value => value.clientId), ["desktop", "desktop"])
      assert.equal(received[1].receipt.viewId, scope.viewId)
      assert.equal(calls.filter(call => call.method === "page").length, 1)
      assert.equal(scheduler.stats().queued, 0)
    } finally { scheduler.close(); views.close() }
  })
})
