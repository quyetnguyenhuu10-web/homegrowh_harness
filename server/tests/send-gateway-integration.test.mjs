import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openServerApp } from "../dist/app.public.js"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"

const principal = { userId: "owner", clientId: "desktop" }
const send = (sendId = "send-1", text = "Hello from remote") => ({
  method: "send", conversationId: "conv-1",
  input: { type: "send", id: sendId, conversationId: "conv-1", text,
    items: { model_id: "model-1", access: "none" } },
})
const stop = () => ({ method: "cancel", conversationId: "conv-1" })
const edit = () => ({ method: "edit_draft", conversationId: "conv-1",
  draftId: "draft-1", text: "Intervene" })
const pause = () => ({ method: "pause", conversationId: "conv-1", sendId: "send-1" })

async function backendFixture(receive) {
  const seen = []
  const path = "/" + "a".repeat(48) + "/api"
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== path) {
      response.writeHead(404).end()
      return
    }
    let body = ""
    for await (const chunk of request) body += chunk.toString("utf8")
    const payload = JSON.parse(body)
    seen.push(payload.request)
    await receive(payload.request, response)
  })
  await new Promise((done, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", done)
  })
  return {
    seen, url: "http://127.0.0.1:" + server.address().port + path,
    async close() {
      server.closeAllConnections()
      await new Promise(done => server.close(done))
    },
  }
}
function options(directory, url) {
  return {
    dbFile: join(directory, "commands.sqlite"), streamEpoch: "send-epoch-v0",
    backends: [{ backendId: "backend-one", apiUrl: url }],
    users: [{ userId: "owner", clientIds: ["desktop", "phone"],
      conversations: [{ conversationId: "conv-1", backendId: "backend-one" }] }],
  }
}
async function temp(run, receive) {
  const directory = mkdtempSync(join(tmpdir(), "hh-gateway-send-v0-"))
  const backend = await backendFixture(receive)
  try { await run(directory, backend) }
  finally {
    await backend.close()
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
async function drain(app, direction, count) {
  const output = []
  for (let n = 0; n < count; n++) {
    const item = await app.dispatchOne(direction)
    assert.ok(item, "Expected a queued " + direction + " packet")
    output.push(item.claim.priority)
  }
  assert.equal(await app.dispatchOne(direction), null)
  return output
}
function accepted(request, response) {
  const value = request.method === "send"
    ? { accepted: true, sendId: request.input.id }
    : request.method === "edit_draft"
      ? { type: "intervention", status: "queued", id: request.draftId,
        conversationId: request.conversationId, text: request.text }
      : { accepted: true, sendId: "send-1" }
  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify({ value, error: null }))
}

test("text-only Send goes to canonical Backend /api once with P3, below Stop>Edit>Pause", async () => {
  await temp(async (directory, backend) => {
    let app = openServerApp(options(directory, backend.url))
    const commands = [
      ["send-outer", send()],
      ["pause-outer", pause()],
      ["edit-outer", edit()],
      ["stop-outer", stop()],
    ]
    try {
      for (const [requestId, command] of commands)
        assert.equal(app.submit(principal, { requestId, command }).status, "queued")
      assert.deepEqual(await drain(app, "app_to_gateway", 4), ["P0", "P1", "P2", "P3"])
      assert.deepEqual(await drain(app, "gateway_to_backend", 4), ["P0", "P1", "P2", "P3"])
      assert.deepEqual(backend.seen.map(item => item.method),
        ["cancel", "edit_draft", "pause", "send"])
      assert.deepEqual(backend.seen[3], { method: "send", input: send().input })
      const receipt = app.readReceipt(principal, {
        requestId: "send-outer", conversationId: "conv-1", method: "send",
      })
      assert.equal(receipt.backendIncoming.state, "applied")
      assert.deepEqual(JSON.parse(receipt.backendIncoming.resultJson),
        { status: "accepted", accepted: true, sendId: "send-1" })
      assert.equal(receipt.finalized, undefined,
        "Backend Send admission must not be considered Native Session finalization")
      assert.equal(app.submit(principal, { requestId: "send-outer",
        command: send() }).status, "existing")
      assert.throws(() => app.submit(principal, { requestId: "send-outer",
        command: send("send-1", "tampered") }), issue => issue.type === "duplicate_identity")
      assert.equal(backend.seen.length, 4)
      app.close()
      app = openServerApp(options(directory, backend.url))
      assert.equal(app.submit(principal, { requestId: "send-outer",
        command: send() }).status, "existing")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(backend.seen.length, 4)
    } finally { app.close() }
  }, accepted)
})

test("Send admission rejects missing fields, image/MCP and forged owner before any journal entry", async () => {
  await temp(async (directory, backend) => {
    const app = openServerApp(options(directory, backend.url))
    try {
      const malformed = [
        { ...send(), backendId: "forged" },
        { ...send(), priorityLane: "stop" },
        { ...send(), input: { ...send().input, conversationId: "other" } },
        { ...send(), input: { ...send().input, images: [] } },
        { ...send(), input: { ...send().input, mcpMentions: [] } },
        { ...send(), input: { ...send().input, text: "" } },
        { ...send(), input: { ...send().input, text: "\ud800" } },
        { ...send(), input: { ...send().input, text: "\udc00" } },
        { ...send(), input: { ...send().input, items: { model_id: "model-1" } } },
        { ...send(), input: { ...send().input, items: {
          model_id: "model-1", access: "none", arbitrary: true,
        } } },
      ]
      malformed.forEach((command, index) =>
        assert.throws(() => app.submit(principal, { requestId: "bad-" + index,
          command }), issue => issue.source === "harness_server"))
      assert.throws(() => app.submit({ userId: "owner", clientId: "unknown" }, {
        requestId: "forged-device", command: send(),
      }), issue => issue.type === "permission_denied")
      assert.equal(backend.seen.length, 0)
      assert.equal(app.stats().queued, 0)
    } finally { app.close() }
  }, accepted)
})

test("Send ambiguous backend disconnect is durable unresolved and NEVER repeated after SQLite reopen", async () => {
  await temp(async (directory, backend) => {
    let app = openServerApp(options(directory, backend.url))
    const input = { requestId: "ambiguous-send", command: send("send-abort") }
    try {
      app.submit(principal, input)
      assert.deepEqual(await drain(app, "app_to_gateway", 1), ["P3"])
      await assert.rejects(app.dispatchOne("gateway_to_backend"))
      const first = app.readReceipt(principal, {
        requestId: input.requestId, conversationId: "conv-1", method: "send",
      })
      assert.equal(first.backendIncoming.state, "processing")
      assert.equal(backend.seen.length, 1)
    } finally {
      try { app.close() } catch { /* unresolved is an intentional fail-fast */ }
    }
    app = openServerApp(options(directory, backend.url))
    try {
      assert.equal(app.submit(principal, input).status, "existing")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(backend.seen.length, 1,
        "Gateway must not run a second Send to compensate for a missing HTTP receipt")
    } finally {
      try { app.close() } catch { /* unresolved is retained for manual reconciliation */ }
    }
  }, async (_request, response) => { response.destroy() })
})

test("real authenticated HTTP /v1/commands text-only Send returns admission and scoped receipt", async () => {
  await temp(async (directory, backend) => {
    const app = openServerApp(options(directory, backend.url))
    const primaryToken = "gateway-primary-" + "x".repeat(48)
    const otherToken = "gateway-other-" + "y".repeat(48)
    const listener = await startPrivateGatewayHttp({
      port: 0,
      authenticate: token => token === primaryToken ? principal
        : token === otherToken ? { userId: "owner", clientId: "phone" } : null,
      submit: (identity, request) => app.submit(identity, request),
      receipt: (identity, requestId) => app.readReceipt(identity, requestId),
    })
    try {
      const commandUrl = new URL("/v1/commands", listener.url)
      const submit = (requestId, command, token = primaryToken) => fetch(commandUrl, {
        method: "POST",
        headers: { Authorization: "Bearer " + token,
          "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, command }),
      })
      const denied = await submit("bad-auth", send(), "wrong-secret")
      assert.equal(denied.status, 401)
      const forged = await submit("forged-user", {
        ...send(), userId: "attacker", priorityLane: "stop",
      })
      assert.equal(forged.status, 400)
      const admitted = await submit("send-http-v0", send("send-http-v0"))
      assert.equal(admitted.status, 202)
      const initial = await admitted.json()
      assert.deepEqual({ status: initial.status, priority: initial.priority },
        { status: "queued", priority: "P3" })
      assert.equal(backend.seen.length, 0,
        "HTTP admission must not synchronously invoke a native Send")
      assert.deepEqual(await drain(app, "app_to_gateway", 1), ["P3"])
      assert.deepEqual(await drain(app, "gateway_to_backend", 1), ["P3"])
      assert.equal(backend.seen.length, 1)
      assert.deepEqual(backend.seen[0], { method: "send", input: send("send-http-v0").input })
      const receipt = await fetch(new URL("/v1/receipts/send-http-v0", listener.url), {
        headers: { Authorization: "Bearer " + primaryToken },
      })
      assert.equal(receipt.status, 200)
      const result = await receipt.json()
      assert.equal(result.backendIncoming.state, "applied")
      assert.deepEqual(JSON.parse(result.backendIncoming.resultJson),
        { status: "accepted", accepted: true, sendId: "send-http-v0" })
      assert.equal(result.finalized, undefined)
      const crossDevice = await fetch(new URL("/v1/receipts/send-http-v0", listener.url), {
        headers: { Authorization: "Bearer " + otherToken },
      })
      assert.equal(crossDevice.status, 404)
      const duplicate = await submit("send-http-v0", send("send-http-v0"))
      assert.equal(duplicate.status, 202)
      assert.equal((await duplicate.json()).status, "existing")
      assert.equal(backend.seen.length, 1,
        "A duplicate client HTTP request must not reissue the native Send")
    } finally {
      await listener.close()
      app.close()
    }
  }, accepted)
})
