import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openServerApp } from "../dist/app.public.js"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"

const TOKEN = "local-only-test-token-" + "a".repeat(48)
const MOBILE_TOKEN = "mobile-only-test-token-" + "c".repeat(48)
const BACKEND_PATH = "/" + "b".repeat(48) + "/api"

async function createBackendFixture() {
  const calls = []
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== BACKEND_PATH) {
      response.writeHead(404)
      response.end()
      return
    }
    let raw = ""
    for await (const chunk of request) raw += chunk.toString()
    const data = JSON.parse(raw)
    calls.push(data.request)
    const command = data.request
    const value = command.method === "edit_draft"
      ? { type: "intervention", id: command.draftId,
        conversationId: command.conversationId, text: command.text, status: "queued" }
      : { accepted: true, sendId: "send-1" }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ value, error: null }))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  return {
    calls, url: "http://127.0.0.1:" + address.port + BACKEND_PATH,
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test("server/ owns authenticated loopback ingress and dispatch to real HTTP backend port", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-server-integration-"))
  const backend = await createBackendFixture()
  const app = openServerApp({
    dbFile: join(directory, "gateway.sqlite"),
    streamEpoch: "epoch-1",
    backends: [{ backendId: "backend-1", apiUrl: backend.url }],
    users: [
      { userId: "user-1", clientIds: ["desktop", "mobile"],
        conversations: [{ conversationId: "conversation-1", backendId: "backend-1" }] },
    ],
  })
  const principal = { userId: "user-1", clientId: "desktop" }
  const listener = await startPrivateGatewayHttp({
    port: 0,
    authenticate: token => token === TOKEN ? principal
      : token === MOBILE_TOKEN ? { userId: "user-1", clientId: "mobile" } : null,
    submit: (identity, payload) => app.submit(identity, payload),
    receipt: (identity, lookup) => app.readReceipt(identity, lookup),
  })
  const endpoint = new URL("/v1/commands", listener.url)
  const submit = async (requestId, command, bearer = TOKEN) =>
    fetch(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, command }),
    })
  try {
    const unauthorized = await submit("bad-auth",
      { method: "cancel", conversationId: "conversation-1" }, "wrong-token")
    assert.equal(unauthorized.status, 401)
    assert.equal(backend.calls.length, 0)

    // Submit from lowest to highest priority. The HTTP response is only
    // admission: backend is never invoked inside the ingress callback.
    const commands = [
      ["pause-1", { method: "pause", conversationId: "conversation-1", sendId: "send-1" }],
      ["edit-1", { method: "edit_draft", conversationId: "conversation-1",
        draftId: "draft-1", text: "Backend accepted edit" }],
      ["stop-1", { method: "cancel", conversationId: "conversation-1" }],
    ]
    for (const [requestId, command] of commands) {
      const response = await submit(requestId, command)
      assert.ok(response.status === 200 || response.status === 202,
        "Local ingress must return accepted/queued, not a fake finalization")
      const receipt = await response.json()
      assert.equal(receipt?.status === "paused" || receipt?.status === "stopped", false)
    }
    assert.equal(backend.calls.length, 0)

    const outbound = []
    for (let index = 0; index < commands.length; index++) {
      const result = await app.dispatchOne("app_to_gateway")
      assert.ok(result)
      outbound.push(result.claim.priority)
    }
    assert.deepEqual(outbound, ["P0", "P1", "P2"])
    const forwarded = []
    for (let index = 0; index < commands.length; index++) {
      const result = await app.dispatchOne("gateway_to_backend")
      assert.ok(result)
      forwarded.push(result.claim.priority)
    }
    assert.deepEqual(forwarded, ["P0", "P1", "P2"])
    assert.deepEqual(backend.calls.map(request => request.method),
      ["cancel", "edit_draft", "pause"])

    const receiptUrl = new URL("/v1/receipts/stop-1", listener.url)
    const stored = await fetch(receiptUrl, {
      headers: { Authorization: "Bearer " + TOKEN },
    })
    assert.equal(stored.status, 200)
    const result = await stored.json()
    assert.equal(result.backendIncoming.state, "applied")
    assert.equal(result.backendIncoming.sequence, "1")
    assert.equal(JSON.parse(result.backendIncoming.resultJson).accepted, true)
    assert.equal(result.status === "stopped" || result.status === "finalized", false,
      "Stop acceptance/receipt is not proof of completed finalization")
    const otherDevice = await fetch(receiptUrl, {
      headers: { Authorization: "Bearer " + MOBILE_TOKEN },
    })
    assert.equal(otherDevice.status, 404,
      "A second authorized device must not infer a foreign device's request receipt")

    // The client cannot select a different conversation/backend by forging
    // extra route information in JSON; config decides user/owner binding.
    const crossed = await submit("cross-scope",
      { method: "cancel", conversationId: "another-conversation",
        backendId: "backend-evil", priorityLane: "stop" })
    assert.ok(crossed.status >= 400)
    assert.equal(backend.calls.length, 3)
  } finally {
    await listener.close()
    app.close()
    await backend.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
