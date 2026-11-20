import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openServerApp } from "../dist/app.public.js"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"

const desktop = { userId: "owner", clientId: "desktop" }
const token = "p1-draft-owner-" + "a".repeat(48)
const phoneToken = "p1-draft-phone-" + "b".repeat(48)
const queue = (id = "draft-1", text = "Please check the draft") => ({
  method: "queue_draft", conversationId: "conv-1",
  input: { id, conversationId: "conv-1", text },
})
const remove = (draftId = "draft-1") => ({
  method: "remove_draft", conversationId: "conv-1", draftId,
})
const stop = { method: "cancel", conversationId: "conv-1" }
const pause = { method: "pause", conversationId: "conv-1", sendId: "send-1" }
const send = { method: "send", conversationId: "conv-1",
  input: { type: "send", id: "send-1", conversationId: "conv-1",
    text: "Initial user turn", items: { model_id: "model-1", access: "none" } } }

function resultFor(request) {
  switch (request.method) {
    case "queue_draft":
      return { type: "intervention", id: request.input.id,
        conversationId: request.input.conversationId,
        text: request.input.text, status: "queued" }
    case "remove_draft": return { removed: true }
    case "send": return { accepted: true, sendId: request.input.id }
    default: return { accepted: true, sendId: "send-1" }
  }
}
async function withBackend(run, responseFor = resultFor) {
  const root = mkdtempSync(join(tmpdir(), "hh-draft-p1-gateway-"))
  const path = "/" + "f".repeat(48) + "/api"
  const seen = []
  const server = createServer(async (req, res) => {
    if (req.url !== path || req.method !== "POST") {
      res.writeHead(404).end()
      return
    }
    let body = ""
    for await (const part of req) body += part.toString("utf8")
    const { request } = JSON.parse(body)
    seen.push(request)
    const value = await responseFor(request, res)
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ value, error: null }))
    }
  })
  await new Promise((done, fail) => {
    server.once("error", fail)
    server.listen(0, "127.0.0.1", done)
  })
  const apiUrl = "http://127.0.0.1:" + server.address().port + path
  const config = {
    dbFile: join(root, "gateway.sqlite"), streamEpoch: "draft-p1-epoch",
    backends: [{ backendId: "backend-a", apiUrl }],
    users: [{ userId: "owner", clientIds: ["desktop", "phone"],
      conversations: [{ conversationId: "conv-1", backendId: "backend-a" }] }],
  }
  try { await run({ config, seen }) }
  finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
async function drain(app, direction, count) {
  const items = []
  for (let index = 0; index < count; index++) {
    const next = await app.dispatchOne(direction)
    assert.ok(next, "Expected " + direction + " packet at " + index)
    items.push(next.claim.priority)
  }
  assert.equal(await app.dispatchOne(direction), null)
  return items
}

test("P1 queue/remove remain native Composer commands and preserve FIFO behind Stop", async () => {
  await withBackend(async ({ config, seen }) => {
    let app = openServerApp(config)
    const inputs = [
      ["start", send], ["pause", pause], ["queue", queue()],
      ["remove", remove()], ["stop", stop],
    ]
    try {
      for (const [requestId, command] of inputs)
        assert.equal(app.submit(desktop, { requestId, command }).priority,
          requestId === "stop" ? "P0"
            : requestId === "pause" ? "P2" : requestId === "start" ? "P3" : "P1")
      assert.deepEqual(await drain(app, "app_to_gateway", 5),
        ["P0", "P1", "P1", "P2", "P3"])
      assert.deepEqual(await drain(app, "gateway_to_backend", 5),
        ["P0", "P1", "P1", "P2", "P3"])
      assert.deepEqual(seen.map(item => item.method),
        ["cancel", "queue_draft", "remove_draft", "pause", "send"])
      assert.deepEqual(seen[2], { method: "remove_draft",
        conversationId: "conv-1", draftId: "draft-1" })
      assert.deepEqual(seen[1], { method: "queue_draft", input: queue().input })
      const removed = app.readReceipt(desktop, {
        requestId: "remove", conversationId: "conv-1", method: "remove_draft",
      })
      assert.equal(removed.backendIncoming.state, "applied")
      assert.deepEqual(JSON.parse(removed.backendIncoming.resultJson),
        { status: "removed", removed: true, draftId: "draft-1" })
      const queued = app.readReceipt(desktop, {
        requestId: "queue", conversationId: "conv-1", method: "queue_draft",
      })
      assert.equal(queued.backendIncoming.state, "applied")
      assert.deepEqual(JSON.parse(queued.backendIncoming.resultJson),
        { status: "queued", type: "intervention", id: "draft-1",
          conversationId: "conv-1", text: queue().input.text })
      assert.equal(queued.finalized, undefined)
      assert.equal(app.submit(desktop, { requestId: "queue", command: queue() }).status,
        "existing")
      assert.throws(() => app.submit(desktop, {
        requestId: "queue", command: queue("draft-1", "tampered"),
      }), error => error.type === "duplicate_identity")
      app.close()
      app = openServerApp(config)
      assert.equal(app.submit(desktop, { requestId: "remove", command: remove() }).status,
        "existing")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(seen.length, 5)
    } finally { app.close() }
  })
})

test("authenticated HTTP admits strict P1 draft queue/remove, blocks forged scope and device receipt", async () => {
  await withBackend(async ({ config, seen }) => {
    const app = openServerApp(config)
    const http = await startPrivateGatewayHttp({
      port: 0,
      authenticate: credential => credential === token ? desktop
        : credential === phoneToken ? { userId: "owner", clientId: "phone" } : null,
      submit: (principal, request) => app.submit(principal, request),
      receipt: (principal, requestId) => app.readReceipt(principal, requestId),
    })
    const submit = (requestId, command, credential = token) =>
      fetch(new URL("/v1/commands", http.url), {
        method: "POST",
        headers: { Authorization: "Bearer " + credential,
          "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, command }),
      })
    try {
      let invalidIndex = 0
      for (const command of [
        { ...queue(), userId: "forged" },
        { ...queue(), priorityLane: "stop" },
        { ...queue(), input: { ...queue().input, conversationId: "other" } },
        { ...queue(), input: { ...queue().input, images: [] } },
        { ...queue(), input: { ...queue().input, text: "" } },
        { ...queue(), input: { ...queue().input, text: "\ud800" } },
        { ...queue(), input: { ...queue().input, text: "\udc00" } },
        { ...queue(), input: { ...queue().input, id: "\ud800" } },
        { ...remove(), draftId: "\udc00" },
        { ...queue(), input: { ...queue().input, id: "🟡".repeat(90) } },
        { ...remove(), draftId: "" },
        { ...remove(), backendId: "other" },
        { method: "confirm_draft", conversationId: "conv-1",
          draftId: "draft-1", confirmRequestId: "untrusted-source-proof" },
      ]) {
        const caseId = invalidIndex++
        const response = await submit("invalid-" + caseId, command)
        assert.ok(response.status === 400 || response.status === 404,
          "Unimplemented/invalid Composer command #" + caseId
          + " status " + response.status + " must not be enqueued")
      }
      const forbidden = await submit("bad-auth", queue(), "wrong")
      assert.equal(forbidden.status, 401)
      assert.equal(seen.length, 0)
      const admitQueue = await submit("queue-http", queue())
      assert.equal(admitQueue.status, 202)
      assert.equal((await admitQueue.json()).priority, "P1")
      const admitRemove = await submit("remove-http", remove())
      assert.equal(admitRemove.status, 202)
      assert.equal((await admitRemove.json()).priority, "P1")
      assert.deepEqual(await drain(app, "app_to_gateway", 2), ["P1", "P1"])
      assert.deepEqual(await drain(app, "gateway_to_backend", 2), ["P1", "P1"])
      assert.equal(seen.length, 2)
      const receipt = await fetch(new URL("/v1/receipts/queue-http", http.url), {
        headers: { Authorization: "Bearer " + token },
      })
      assert.equal(receipt.status, 200)
      assert.equal((await receipt.json()).backendIncoming.state, "applied")
      const otherDevice = await fetch(new URL("/v1/receipts/queue-http", http.url), {
        headers: { Authorization: "Bearer " + phoneToken },
      })
      assert.equal(otherDevice.status, 404)
    } finally {
      await http.close()
      app.close()
    }
  })
})

test("native draft queue lost ACK stays processing across restart, never silently requeues", async () => {
  await withBackend(async ({ config, seen }) => {
    let app = openServerApp(config)
    try {
      app.submit(desktop, { requestId: "draft-lost-ack", command: queue() })
      await drain(app, "app_to_gateway", 1)
      await assert.rejects(app.dispatchOne("gateway_to_backend"))
      const receipt = app.readReceipt(desktop, {
        requestId: "draft-lost-ack", conversationId: "conv-1", method: "queue_draft",
      })
      assert.equal(receipt.backendIncoming.state, "processing")
      assert.equal(seen.length, 1)
    } finally {
      try { app.close() } catch { /* Ambiguous native outcome stays unresolved. */ }
    }
    app = openServerApp(config)
    try {
      assert.equal(app.submit(desktop, {
        requestId: "draft-lost-ack", command: queue(),
      }).status, "existing")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(seen.length, 1)
    } finally {
      try { app.close() } catch { /* Must still release SQLite handles. */ }
    }
  }, async (_request, response) => { response.destroy() })
})
