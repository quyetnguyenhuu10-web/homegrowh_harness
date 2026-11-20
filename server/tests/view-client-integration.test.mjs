import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openServerViewRuntime } from "../dist/view_runtime.public.js"
import { openBackendEventRelay } from "../dist/backend_event_relay.public.js"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"
import {
  createChatClientState, createClientViewRpc, createVerifiedClientEventReplay,
} from "../../package/chat-client/dist/index.js"
import { renderBuffer, reply } from "../../package/chat-client/tests/fixtures.mjs"

const TOKEN = "a".repeat(48)
const OWNER = "c".repeat(64)
const EPOCH = "12345678-1234-4234-8234-123456789abc"
const sha = input => "sha256:" + createHash("sha256").update(input, "utf8").digest("hex")
const principals = {
  desktop: { userId: "only-user", clientId: "desktop" },
  mobile: { userId: "only-user", clientId: "mobile" },
}
function native(request) {
  if (request.method === "open") {
    assert.equal(request.secondary, true)
    return { model_id: "model-id" }
  }
  if (request.method === "page") return {
    type: "batch", direction: request.page.direction,
    response: { requestId: request.page.requestId, hasMore: false,
      hasOlder: false, hasNewer: true },
    mutations: [{ type: "prepend", items: [reply("older-" + request.viewId)] }],
  }
  if (request.method === "resync") return {
    conversationId: request.conversationId, viewId: request.viewId,
    atTail: false, rows: [reply("snapshot-" + request.viewId)],
    activities: [], conversations: [], status: "",
  }
  if (request.method === "release_view") return true
  throw Error("Unexpected Native request")
}
async function backendFixture() {
  const messages = []
  const commands = []
  const server = createServer(async (request, response) => {
    const target = new URL(request.url, "http://127.0.0.1")
    if (target.pathname === "/" + TOKEN + "/api") {
      if (request.method !== "POST"
        || request.headers["x-hh-gateway-owner"] !== OWNER)
        return response.writeHead(403).end()
      let body = ""
      for await (const part of request) body += part.toString("utf8")
      const command = JSON.parse(body).request
      commands.push(command)
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ value: native(command), error: null }))
      return
    }
    if (target.pathname === "/" + TOKEN + "/events-after"
      && request.method === "GET") {
      const after = target.searchParams.get("after")
      const limit = Number(target.searchParams.get("limit"))
      if ((after !== "0" && !after?.startsWith(EPOCH + ".")) || limit < 1 || limit > 512)
        return response.writeHead(409).end()
      const start = after === "0" ? 0 : Number(after.slice(EPOCH.length + 1))
      if (!Number.isSafeInteger(start) || start < 0 || start > messages.length)
        return response.writeHead(409).end()
      const events = messages.slice(start, start + limit)
      const last = start + events.length
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({
        streamId: "chat-workspace", streamEpoch: EPOCH,
        headSequence: String(messages.length), nextSequence: String(last + 1),
        hasMore: last < messages.length, events,
      }))
      return
    }
    response.writeHead(404).end()
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return {
    apiUrl: "http://127.0.0.1:" + server.address().port + "/" + TOKEN + "/api",
    commands,
    publish(event) {
      const bodyJson = JSON.stringify(event)
      const n = messages.length + 1
      messages.push({
        id: EPOCH + "." + n, sequence: String(n), messageId: randomUUID(),
        bodyHash: sha(bodyJson), bodyJson,
      })
    },
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
function headless(conversationId) {
  const ui = createChatClientState({
    createRenderBuffer: renderBuffer,
    navigation: { open() {} }, activity: { observe() {}, forget() {} },
    contextUsage: { set() {} },
    isRow: row => row && typeof row === "object" && row.type === "reply"
      && typeof row.content === "string",
    maxRenderRows: 240,
  })
  return {
    ui,
    attach(viewId) { return ui.open(conversationId, viewId) },
  }
}

test("real private HTTP + canonical Native view + event relay + headless SDK keep two devices isolated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-client-view-integration-"))
  const backend = await backendFixture()
  const common = {
    dbFile: join(dir, "server.sqlite"),
    backends: [{ backendId: "backend-1", apiUrl: backend.apiUrl, ownerToken: OWNER }],
    users: [{ userId: "only-user", clientIds: ["desktop", "mobile"],
      conversations: [{ conversationId: "conversation", backendId: "backend-1" }] }],
  }
  const views = openServerViewRuntime(common)
  const relay = openBackendEventRelay({
    ...common, dbFile: join(dir, "relay.sqlite"),
    streamEpoch: "gateway-stream-v1",
    viewOwner: query => views.viewOwner(query),
  })
  const listener = await startPrivateGatewayHttp({
    port: 0,
    authenticate(token) {
      return token === "desktop-token" ? principals.desktop
        : token === "mobile-token" ? principals.mobile : null
    },
    submit: async () => ({ status: "unused" }),
    views: {
      open: (p, data) => views.open(p, data),
      page: (p, data) => views.page(p, data),
      resync: (p, data) => views.resync(p, data),
      release: (p, data) => views.release(p, data),
    },
    events: (p, query) => relay.read(p, query),
    eventAck: (p, command) => ({ status: "cursor_applied",
      cursor: relay.ack(p, command) }),
  })
  try {
    function remote(token) {
      const request = async (path, method, body) => {
        const response = await fetch(listener.url + path, {
          method,
          headers: { Authorization: "Bearer " + token,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        if (!response.ok) throw Error("Private API status " + response.status)
        return response.json()
      }
      return {
        viewPort: {
          open: body => request("/v1/views", "POST", body),
          page: ({ viewId, conversationId, page }) =>
            request("/v1/views/" + viewId + "/page", "POST", { conversationId, page }),
          resync: ({ viewId, conversationId }) =>
            request("/v1/views/" + viewId + "/resync?conversationId="
              + encodeURIComponent(conversationId), "GET"),
          release: ({ viewId, conversationId }) =>
            request("/v1/views/" + viewId, "DELETE", { conversationId }),
        },
        read: ({ conversationId, after, limit }) =>
          request("/v1/events?conversationId=" + encodeURIComponent(conversationId)
            + "&after=" + after + "&limit=" + limit, "GET"),
        ack: body => request("/v1/events/ack", "POST", body),
      }
    }
    const dPort = remote("desktop-token")
    const mPort = remote("mobile-token")
    const desktop = headless("conversation")
    const mobile = headless("conversation")
    function mounted(port, client) {
      const rpc = createClientViewRpc({
        conversationId: "conversation", port: port.viewPort,
        applyPage(change) {
          const viewId = rpc.current().viewId
          client.ui.receive({ type: "render", conversationId: "conversation", viewId, change })
        },
        applyResync(snapshot) { client.ui.resync(snapshot) },
      })
      return rpc
    }
    const dRpc = mounted(dPort, desktop)
    const mRpc = mounted(mPort, mobile)
    const dView = await dRpc.open()
    const mView = await mRpc.open()
    assert.notEqual(dView.viewId, mView.viewId)
    desktop.attach(dView.viewId)
    mobile.attach(mView.viewId)
    await dRpc.page({ type: "page", requestId: 1, direction: "older" })
    await mRpc.page({ type: "page", requestId: 1, direction: "older" })
    assert.deepEqual(desktop.ui.current().buffer.snapshot().map(x => x.id),
      ["older-" + dView.viewId])
    assert.deepEqual(mobile.ui.current().buffer.snapshot().map(x => x.id),
      ["older-" + mView.viewId])

    backend.publish({ type: "render", conversationId: "conversation",
      viewId: dView.viewId,
      change: { type: "append", items: [reply("desktop-only")] } })
    backend.publish({ type: "render", conversationId: "conversation",
      viewId: mView.viewId,
      change: { type: "append", items: [reply("mobile-only")] } })
    backend.publish({ type: "timeline_delta", conversationId: "conversation", value: 3 })
    const recovered = await relay.catchUp("backend-1")
    assert.equal(recovered.received, 3)
    assert.equal(recovered.forwarded, 4)

    const renderOnly = raw => {
      if (!raw || raw.type !== "render" && raw.type !== "timeline_delta")
        throw Error("Invalid source event")
      return raw
    }
    function replay(port, client, viewId) {
      return createVerifiedClientEventReplay({
        conversationId: "conversation", viewId, after: "0", limit: 32,
        read: port.read, ack: port.ack, sha256: sha, decode: renderOnly,
        apply: event => client.ui.receive(event),
      })
    }
    const dReplay = replay(dPort, desktop, dView.viewId)
    const mReplay = replay(mPort, mobile, mView.viewId)
    assert.equal((await dReplay.pull()).applied, 2)
    assert.equal((await mReplay.pull()).applied, 2)
    assert.deepEqual(desktop.ui.current().buffer.snapshot().map(x => x.id),
      ["older-" + dView.viewId, "desktop-only"])
    assert.deepEqual(mobile.ui.current().buffer.snapshot().map(x => x.id),
      ["older-" + mView.viewId, "mobile-only"])
    assert.equal(dReplay.state().cursor, "2")
    assert.equal(mReplay.state().cursor, "2")
    assert.equal(backend.commands.filter(c => c.method === "page").length, 2)

    // A mobile bearer may never release the Desktop's View.
    await assert.rejects(mPort.viewPort.release({
      conversationId: "conversation", viewId: dView.viewId,
    }), /404/)
    await dRpc.release()
    await mRpc.release()
  } finally {
    await listener.close()
    relay.close()
    views.close()
    await backend.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})
