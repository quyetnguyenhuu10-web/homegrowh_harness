import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openSendIdLedger } from "@hh/send-id-ledger"
import { openServerApp } from "../dist/app.public.js"

const desktop = { userId: "owner", clientId: "desktop" }
const mobile = { userId: "owner", clientId: "mobile" }
const command = (sendId = "send-1", conversationId = "conv-one", text = "Hello") => ({
  method: "send", conversationId,
  input: { type: "send", id: sendId, conversationId, text,
    items: { model_id: "model-1", access: "none" } },
})
const submitted = (principal, requestId, value) =>
  ({ principal, requestId, command: value })

async function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), "hh-send-id-recovery-"))
  const calls = []
  const path = "/" + "c".repeat(48) + "/api"
  const backend = createServer(async (request, response) => {
    if (request.url !== path || request.method !== "POST") {
      response.writeHead(404).end(); return
    }
    let text = ""
    for await (const chunk of request) text += chunk.toString("utf8")
    const { request: value } = JSON.parse(text)
    calls.push(value)
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      value: { accepted: true, sendId: value.input.id }, error: null,
    }))
  })
  await new Promise((done, reject) => {
    backend.once("error", reject)
    backend.listen(0, "127.0.0.1", done)
  })
  const apiUrl = "http://127.0.0.1:" + backend.address().port + path
  const config = {
    dbFile: join(root, "gateway.sqlite"), streamEpoch: "send-lease-recovery-v0",
    backends: [{ backendId: "backend-a", apiUrl }],
    users: [{ userId: "owner", clientIds: ["desktop", "mobile"],
      conversations: [
        { conversationId: "conv-one", backendId: "backend-a" },
        { conversationId: "conv-two", backendId: "backend-a" },
      ] }],
  }
  try { await run({ calls, config, root }) }
  finally {
    backend.closeAllConnections()
    await new Promise(done => backend.close(done))
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}
async function finish(app, count = 1) {
  for (let i = 0; i < count; i++)
    assert.ok(await app.dispatchOne("app_to_gateway"))
  for (let i = 0; i < count; i++)
    assert.ok(await app.dispatchOne("gateway_to_backend"))
  assert.equal(await app.dispatchOne(), null)
}
function prohibited(app, { principal, requestId, command: value }) {
  assert.throws(() => app.submit(principal, { requestId, command: value }),
    error => error.source === "harness_server" || error.source === "send_id_ledger",
    "Duplicate Send ID must be fenced before queueing a second native Send")
}

test("durable Send-ID is owned by first request across devices, payload changes and backend restart", async () => {
  await fixture(async ({ config, calls }) => {
    let app = openServerApp(config)
    try {
      assert.equal(app.submit(desktop, {
        requestId: "outer-desktop", command: command("same-id"),
      }).status, "queued")
      prohibited(app, submitted(desktop, "other-request", command("same-id")))
      prohibited(app, submitted(mobile, "from-mobile", command("same-id")))
      prohibited(app, submitted(desktop, "other-payload", command("same-id", "conv-one", "tampered")))
      prohibited(app, submitted(desktop, "other-conversation", command("same-id", "conv-two")))
      assert.equal(app.stats().queued, 1)
      await finish(app)
      assert.equal(calls.length, 1)
    } finally { app.close() }

    // The canonical Backend may have restarted, wiping its in-RAM Map;
    // only the server durable Send-ID fence protects a second outer ID.
    app = openServerApp(config)
    try {
      prohibited(app, submitted(mobile, "retry-after-backend-restart", command("same-id")))
      prohibited(app, submitted(desktop, "retry-new-outer-id", command("same-id")))
      assert.equal(app.submit(desktop, {
        requestId: "outer-desktop", command: command("same-id"),
      }).status, "existing")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(calls.length, 1)
    } finally { app.close() }
  })
})

test("Send-ID lease permits independent IDs and backfills historical gateway Send journal", async () => {
  await fixture(async ({ config, calls, root }) => {
    let app = openServerApp(config)
    try {
      app.submit(desktop, { requestId: "historical-a", command: command("historical-id") })
      await finish(app)
    } finally { app.close() }
    assert.equal(calls.length, 1)
    // A changed/empty secondary Send-ID index cannot allow old Gateway
    // Send history to be replayed. Source app_to_gateway journal is the
    // migration's only allowed historical authority.
    const { existsSync, rmSync: remove } = await import("node:fs")
    const sendLedgerPath = config.dbFile + ".send-ids.sqlite"
    if (existsSync(sendLedgerPath)) remove(sendLedgerPath)
    app = openServerApp(config)
    try {
      prohibited(app, submitted(mobile, "new-outer-id", command("historical-id")))
      assert.equal(app.submit(desktop, {
        requestId: "historical-a", command: command("historical-id"),
      }).status, "existing")
      app.submit(mobile, { requestId: "independent", command: command("distinct-id", "conv-two") })
      await finish(app)
      assert.equal(calls.length, 2)
      assert.equal(calls[1].input.id, "distinct-id")
      assert.ok(existsSync(sendLedgerPath))
      assert.ok(sendLedgerPath.startsWith(root))
    } finally { app.close() }
  })
})

test("crash between durable Send-ID claim and Gateway outbox must fail closed even for SAME outer requestId", async () => {
  await fixture(async ({ config, calls }) => {
    const ledger = openSendIdLedger(config.dbFile + ".send-ids.sqlite")
    try {
      const first = ledger.claim({
        backendId: "backend-a", userId: desktop.userId, clientId: desktop.clientId,
        conversationId: "conv-one", requestId: "reserved-before-crash",
        sendId: "orphan-send-id", sendInput: command("orphan-send-id").input,
      })
      assert.equal(first.status, "claimed")
    } finally { ledger.close() }

    const app = openServerApp(config)
    try {
      assert.throws(() => app.submit(desktop, {
        requestId: "reserved-before-crash", command: command("orphan-send-id"),
      }), issue => issue.type === "send_id_unresolved",
      "A crashed pre-outbox lease cannot be blindly replayed even by the same request")
      prohibited(app, submitted(mobile, "other-device", command("orphan-send-id")))
      assert.equal(app.stats().queued, 0)
      assert.equal(await app.dispatchOne(), null)
      assert.equal(calls.length, 0)
    } finally { app.close() }
  })
})
