import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openGatewayTransport } from "../dist/gateway.public.js"
import { openPriorityGatewayRuntime } from "../dist/priority_runtime.public.js"
import { createChatWorkspaceHttpBackendPort } from "../dist/chat_workspace_http_backend.public.js"

const route = {
  userId: "owner", clientId: "desktop", backendId: "backend-one",
  conversationId: "conversation-one", streamEpoch: "native-confirm-v1",
}
const confirm = (draftId = "draft-1") =>
  ({ method: "confirm_draft", conversationId: route.conversationId, draftId })
const queue = () => ({ method: "queue_draft", conversationId: route.conversationId,
  input: { id: "draft-1", conversationId: route.conversationId, text: "Intervene" } })
const pause = () => ({ method: "pause", conversationId: route.conversationId, sendId: "send-1" })
const stop = () => ({ method: "cancel", conversationId: route.conversationId })
const send = () => ({ method: "send", conversationId: route.conversationId,
  input: { type: "send", id: "send-2", conversationId: route.conversationId,
    text: "Please proceed", items: { model_id: "model-1", access: "none" } } })

async function fixture(run, nativeReply) {
  const directory = mkdtempSync(join(tmpdir(), "hh-confirm-gateway-"))
  const requests = []
  const endpoint = "/" + "a".repeat(48) + "/api"
  const http = createServer(async (request, response) => {
    if (request.url !== endpoint || request.method !== "POST") {
      response.writeHead(404).end()
      return
    }
    let body = ""
    for await (const part of request) body += part.toString("utf8")
    const value = JSON.parse(body).request
    requests.push(value)
    const result = await nativeReply(value, response)
    if (!response.writableEnded && !response.destroyed) {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ value: result, error: null }))
    }
  })
  await new Promise((done, reject) => {
    http.once("error", reject)
    http.listen(0, "127.0.0.1", done)
  })
  const backend = createChatWorkspaceHttpBackendPort({
    apiUrl: "http://127.0.0.1:" + http.address().port + endpoint,
    ownerToken: "b".repeat(64), timeoutMs: 750,
  })
  let transport, runtime
  try {
    transport = openGatewayTransport({ dbFile: join(directory, "journal.sqlite"), backend })
    runtime = openPriorityGatewayRuntime({
      transport, applyClientEvent: async () => {
        throw Error("Native inclusion is not synthesized from HTTP confirmation ACK")
      },
    })
    await run({ requests, transport, runtime, backend,
      dbFile: join(directory, "journal.sqlite") })
  } finally {
    try { runtime?.close() } catch { transport?.close() }
    http.closeAllConnections()
    await new Promise(done => http.close(done))
    rmSync(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}
function native(value) {
  if (value.method === "confirm_draft")
    return { accepted: true, draftId: value.draftId, confirmRequestId: value.requestId }
  if (value.method === "queue_draft") return {
    type: "intervention", id: value.input.id,
    conversationId: value.input.conversationId,
    text: value.input.text, status: "queued",
  }
  if (value.method === "send")
    return { accepted: true, sendId: value.input.id }
  return { accepted: true, sendId: "send-1" }
}
async function drain(runtime, direction, count) {
  const ranks = []
  for (let i = 0; i < count; i++) {
    const dispatch = await runtime.dispatchOne(direction)
    assert.ok(dispatch)
    ranks.push(dispatch.claim.priority)
  }
  assert.equal(await runtime.dispatchOne(direction), null)
  return ranks
}

test("P1 confirm delivers exactly one native-correlated ACK, not Session inclusion", async () => {
  await fixture(async ({ requests, runtime, transport }) => {
    runtime.submitClientCommand(route, "p3-send", send())
    runtime.submitClientCommand(route, "p2-pause", pause())
    runtime.submitClientCommand(route, "p1-queue", queue())
    runtime.submitClientCommand(route, "p1-confirm", confirm())
    runtime.submitClientCommand(route, "p0-stop", stop())
    const expected = ["P0", "P1", "P1", "P2", "P3"]
    assert.deepEqual(await drain(runtime, "app_to_gateway", 5), expected)
    assert.deepEqual(await drain(runtime, "gateway_to_backend", 5), expected)
    assert.deepEqual(requests.map(value => value.method),
      ["cancel", "queue_draft", "confirm_draft", "pause", "send"])
    // The Gateway does NOT leak an external requestId directly to the Backend:
    // app->Gateway and Gateway->Backend have separate immutable identities.
    // Native provenance must match the latter, and Server verifies the
    // durable forwarding receipt to map it back to the authenticated outer ID.
    const confirmedRoute = { ...route, priorityLane: "intervention" }
    const forwarded = transport.incomingReceipt(confirmedRoute, "app_to_gateway", "p1-confirm")
    const backendRequestId = JSON.parse(forwarded.resultJson).requestId
    assert.deepEqual(requests[2], { method: "confirm_draft",
      conversationId: route.conversationId, draftId: "draft-1", requestId: backendRequestId })
    const receipt = transport.incomingReceipt(confirmedRoute, "gateway_to_backend", backendRequestId)
    assert.equal(receipt.state, "applied")
    assert.deepEqual(JSON.parse(receipt.resultJson), {
      status: "accepted", accepted: true, draftId: "draft-1", confirmRequestId: backendRequestId,
    })
    assert.equal(transport.replayOutgoing(confirmedRoute, "backend_to_gateway", "0").events.length, 0)
    assert.equal(transport.replayOutgoing(confirmedRoute, "gateway_to_app", "0").events.length, 0)
  }, native)
})

test("confirm rejects caller-controlled correlation and mismatched native ACK", async () => {
  await fixture(async ({ runtime, requests }) => {
    for (const command of [
      { ...confirm(), confirmRequestId: "attacker" },
      { ...confirm(), priorityLane: "stop" },
      { ...confirm(), userId: "other" },
      { ...confirm(), draftId: "" },
      { ...confirm(), draftId: "\ud800" },
    ]) assert.throws(() => runtime.submitClientCommand(route, "bad", command))
    assert.equal(requests.length, 0)
    runtime.submitClientCommand(route, "confirm-1", confirm())
    await drain(runtime, "app_to_gateway", 1)
    await assert.rejects(runtime.dispatchOne("gateway_to_backend"))
    assert.equal(requests.length, 1)
  }, command => ({
    accepted: true, draftId: command.draftId, confirmRequestId: "wrong-request",
  }))
})

test("lost native confirm ACK remains processing on SQLite reopen; no blind resend", async () => {
  await fixture(async ({ runtime, transport, requests, dbFile }) => {
    runtime.submitClientCommand(route, "one-confirm", confirm())
    await drain(runtime, "app_to_gateway", 1)
    await assert.rejects(runtime.dispatchOne("gateway_to_backend"))
    assert.equal(requests.length, 1)
    const confirmedRoute = { ...route, priorityLane: "intervention" }
    const forwarded = transport.incomingReceipt(confirmedRoute, "app_to_gateway", "one-confirm")
    const backendRequestId = JSON.parse(forwarded.resultJson).requestId
    assert.equal(transport.incomingReceipt(confirmedRoute, "gateway_to_backend", backendRequestId).state,
      "processing")
    const reopened = openGatewayTransport({ dbFile, backend: {
      editDraft: async () => { throw Error("unexpected edit") },
      pause: async () => { throw Error("unexpected pause") },
      cancel: async () => { throw Error("unexpected cancel") },
      confirmDraft: async () => { throw Error("NEVER REPLAY NATIVE CONFIRM") },
    } })
    try {
      assert.equal(reopened.incomingReceipt(confirmedRoute, "gateway_to_backend", backendRequestId).state,
        "processing")
      assert.equal(reopened.replayOutgoing(confirmedRoute, "gateway_to_backend", "0").events.length, 1)
    } finally { reopened.close() }
  }, async (_command, response) => { response.destroy(); return null })
})
