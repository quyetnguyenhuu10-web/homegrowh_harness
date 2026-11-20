import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { startServerMain } from "../runner/dist/main.public.js"

const token = "gateway-private-token-" + "z".repeat(48)
const backendPath = "/" + "c".repeat(48) + "/api"

async function backendFixture() {
  const calls = []
  const server = createServer(async (request, response) => {
    let body = ""
    for await (const part of request) body += part.toString()
    if (request.method !== "POST" || request.url !== backendPath) {
      response.writeHead(404)
      response.end()
      return
    }
    const { request: command } = JSON.parse(body)
    calls.push(command)
    const value = command.method === "edit_draft"
      ? { type: "intervention", id: command.draftId, conversationId: command.conversationId,
        text: command.text, status: "queued" }
      : { accepted: true, sendId: "send-1" }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ value, error: null }))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return {
    calls,
    apiUrl: "http://127.0.0.1:" + server.address().port + backendPath,
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function awaitReceipt(baseUrl, requestId, maxWaitMs = 5000) {
  const until = Date.now() + maxWaitMs
  const url = new URL("/v1/receipts/" + encodeURIComponent(requestId), baseUrl)
  for (;;) {
    const response = await fetch(url, {
      headers: { Authorization: "Bearer " + token },
    })
    if (response.status === 200) {
      const value = await response.json()
      if (value.backendIncoming?.state === "applied"
        || value.backendIncoming?.state === "rejected")
        return value
    } else assert.equal(response.status, 404)
    if (Date.now() >= until) throw Error("Gateway dispatch pump did not settle request " + requestId)
    await delay(25)
  }
}

test("server/runner CLI starts real loopback ingress and automatically drains both command hops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-server-boot-"))
  const backend = await backendFixture()
  const configFile = join(dir, "server-config.json")
  writeFileSync(configFile, JSON.stringify({
    dbFile: join(dir, "gateway.sqlite"), streamEpoch: "epoch-boot-1",
    backends: [{ backendId: "node-a", apiUrl: backend.apiUrl }],
    users: [{ userId: "local-owner", clientIds: ["desktop", "mobile"],
      conversations: [{ conversationId: "conversation-1", backendId: "node-a" }] }],
  }))
  let server
  try {
    server = await startServerMain({
      HH_SERVER_CONFIG_FILE: configFile,
      HH_SERVER_INTERNAL_TOKEN: token,
      HH_SERVER_PORT: "0",
    })
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    const unauthorized = await fetch(new URL("/v1/commands", server.url), {
      method: "POST",
      headers: { "content-type": "application/json",
        Authorization: "Bearer wrong" },
      body: JSON.stringify({ requestId: "bad", command: {
        method: "cancel", conversationId: "conversation-1",
      } }),
    })
    assert.equal(unauthorized.status, 401)
    const commands = [
      ["edit-1", { method: "edit_draft", conversationId: "conversation-1",
        draftId: "draft-1", text: "Server-side update" }],
      ["stop-1", { method: "cancel", conversationId: "conversation-1" }],
    ]
    for (const [requestId, command] of commands) {
      const response = await fetch(new URL("/v1/commands", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ requestId, command }),
      })
      assert.equal(response.status, 202)
      const admission = await response.json()
      assert.equal(admission.status, "queued",
        "HTTP 200 confirms local admission, not backend/Native finalization")
    }
    const edit = await awaitReceipt(server.url, "edit-1")
    const stop = await awaitReceipt(server.url, "stop-1")
    assert.equal(edit.backendIncoming.state, "applied")
    assert.equal(stop.backendIncoming.state, "applied")
    assert.equal(JSON.parse(stop.backendIncoming.resultJson).accepted, true)
    assert.equal(stop.finalized, undefined, "Stop accepted does not prove Session stopped")
    assert.deepEqual(backend.calls.map(command => command.method).sort(),
      ["cancel", "edit_draft"])

    // Lost HTTP response does not justify calling a backend operation twice.
    const duplicate = await fetch(new URL("/v1/commands", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ requestId: "stop-1", command: {
        method: "cancel", conversationId: "conversation-1",
      } }),
    })
    assert.equal(duplicate.status, 202)
    assert.equal((await duplicate.json()).status, "existing")
    assert.equal(backend.calls.length, 2)
  } finally {
    if (server) await server.close()
    await backend.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
