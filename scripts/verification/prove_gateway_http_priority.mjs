/**
 * Real HTTP transport composition proof for Gateway slices 2D/2E.
 * Uses an ephemeral loopback Node HTTP server implementing Chat Workspace's
 * exact POST /api Result wire shape. Backend event ingress is separately
 * simulated: current Chat Workspace SSE is NOT sequenced or replayable yet.
 *
 * Prerequisites:
 *   npm --prefix package/harness-gateway run build
 *   node --test scripts/verification/prove_gateway_http_priority.mjs
 */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createChatWorkspaceHttpBackendPort, classifyChatWorkspaceHttpFailure } from
  "../../package/harness-gateway/dist/chat_workspace_http_backend.public.js"
import { openGatewayTransport } from
  "../../package/harness-gateway/dist/gateway.public.js"
import { openPriorityGatewayRuntime } from
  "../../package/harness-gateway/dist/priority_runtime.public.js"

const route = (clientId, priorityLane) => ({
  userId: "user-1", conversationId: "conv-1", backendId: "backend-1",
  clientId, streamEpoch: "epoch-1",
  ...(priorityLane ? { priorityLane } : {}),
})
async function httpFixture(handler, execute) {
  const calls = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk.toString()
    const parsed = JSON.parse(body)
    calls.push({ request: parsed.request, url: req.url })
    const result = await handler(parsed.request)
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(result && Object.hasOwn(result, "__result")
      ? Reflect.get(result, "__result") : { value: result, error: null }))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const bearer = "f".repeat(48)
  const apiUrl = "http://127.0.0.1:" + address.port + "/" + bearer + "/api"
  try { await execute({ calls, apiUrl }) }
  finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

test("real HTTP port + durable priority runtime: both ways Stop > edit > Pause", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-priority-http-proof-"))
  const sendId = "send-1"
  const delivered = []
  const backend = async request => {
    if (request.method === "edit_draft") return {
      type: "intervention", id: request.draftId,
      conversationId: request.conversationId,
      text: request.text, status: "queued",
    }
    return { accepted: true, sendId }
  }
  try {
    await httpFixture(backend, async ({ calls, apiUrl }) => {
      const transport = openGatewayTransport({
        dbFile: join(directory, "journal.sqlite"),
        backend: createChatWorkspaceHttpBackendPort({ apiUrl }),
      })
      const rt = openPriorityGatewayRuntime({
        transport,
        applyClientEvent(client, event) {
          delivered.push({ client: client.clientId, event })
        },
      })
      const desktop = route("desktop")
      const mobile = route("mobile")
      try {
        const operations = [
          ["pause", { method: "pause", conversationId: "conv-1", sendId }],
          ["edit", { method: "edit_draft", conversationId: "conv-1",
            draftId: "draft-1", text: "Updated by backend" }],
          ["stop", { method: "cancel", conversationId: "conv-1" }],
        ]
        // Intentionally enqueue from LOW to HIGH priority.
        for (const [id, command] of operations)
          rt.submitClientCommand(desktop, id, command)
        const hop1 = []
        for (let i = 0; i < operations.length; i++) {
          const result = await rt.dispatchOne("app_to_gateway")
          assert.ok(result)
          hop1.push(result.claim.priority)
        }
        assert.deepEqual(hop1, ["P0", "P1", "P2"])
        const hop2 = []
        for (let i = 0; i < operations.length; i++) {
          const result = await rt.dispatchOne("gateway_to_backend")
          assert.ok(result)
          hop2.push(result.claim.priority)
        }
        assert.deepEqual(hop2, ["P0", "P1", "P2"])
        assert.deepEqual(calls.map(call => call.request.method),
          ["cancel", "edit_draft", "pause"])
        assert.ok(calls.every(call => call.url === "/" + "f".repeat(48) + "/api"))
        assert.equal(delivered.length, 0, "HTTP accepted alone cannot update UI")

        const requestId = lane =>
          rt.replayOutgoing(route("desktop", lane), "gateway_to_backend", "0")
            .events[0].messageId
        const stopId = requestId("stop")
        const editId = requestId("intervention")
        const pauseId = requestId("pause")
        // This is explicitly simulated authoritative BACKEND event ingress:
        // HTTP ACKs never create these events automatically.
        rt.publishAuthoritativeEvent(desktop, "pause-event",
          { type: "session_state", state: "paused", requestId: pauseId, sendId },
          [desktop, mobile])
        rt.publishAuthoritativeEvent(desktop, "draft-event",
          { type: "draft_edited", requestId: editId,
            draftId: "draft-1", text: "Updated by backend" }, [desktop, mobile])
        rt.publishAuthoritativeEvent(desktop, "stop-final",
          { type: "session_state", state: "finalized", requestId: stopId, sendId },
          [desktop, mobile])
        const hop3 = []
        for (let i = 0; i < operations.length; i++) {
          const result = await rt.dispatchOne("backend_to_gateway")
          assert.ok(result)
          hop3.push(result.claim.priority)
        }
        assert.deepEqual(hop3, ["P0", "P1", "P2"])
        const hop4 = []
        for (let i = 0; i < operations.length * 2; i++) {
          const result = await rt.dispatchOne("gateway_to_app")
          assert.ok(result)
          hop4.push(result.claim.priority)
        }
        assert.deepEqual(hop4, ["P0", "P0", "P1", "P1", "P2", "P2"])
        for (const device of ["desktop", "mobile"]) {
          const received = delivered.filter(item => item.client === device)
          assert.deepEqual(received.map(item => item.event.type + ":" +
            (item.event.state ?? "edit")), [
              "session_state:finalized", "draft_edited:edit", "session_state:paused",
            ])
        }
        assert.equal(rt.incomingCursor(route("desktop", "stop"),
          "gateway_to_app"), "1")
        assert.equal(rt.incomingCursor(route("mobile", "stop"),
          "gateway_to_app"), "1")
      } finally {
        rt.close()
      }
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("definitive backend edit rejection keeps full error, no UI edit or blind retry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-rejection-proof-"))
  const error = {
    source: "chat_workspace", operation: "edit_draft", type: "state_error",
    message: "Draft is no longer editable",
    data: [{ draftId: "draft-1", detail: "not queued" }],
    causes: [{
      source: "intervention_queue", operation: "edit", type: "state_error",
      message: "Invalid state", data: [{ status: "submitting" }], causes: [],
    }],
  }
  try {
    await httpFixture(() => ({ __result: { value: null, error } }),
      async ({ calls, apiUrl }) => {
        const dbFile = join(directory, "journal.sqlite")
        const desktop = route("desktop")
        const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
        const transport = openGatewayTransport({
          dbFile, backend, classifyBackendFailure: classifyChatWorkspaceHttpFailure,
        })
        let appliedEvents = 0
        const runtime = openPriorityGatewayRuntime({
          transport, applyClientEvent() { appliedEvents++ },
        })
        const command = { method: "edit_draft", conversationId: "conv-1",
          draftId: "draft-1", text: "Edit must reject" }
        runtime.submitClientCommand(desktop, "edit-rejected", command)
        await runtime.dispatchOne("app_to_gateway")
        const returned = await runtime.dispatchOne("gateway_to_backend")
        assert.equal(returned.outcome, "rejected")
        assert.equal(calls.length, 1)
        const backendCommand = runtime.replayOutgoing(route("desktop", "intervention"),
          "gateway_to_backend", "0").events[0]
        const receipt = runtime.incomingReceipt(route("desktop", "intervention"),
          "gateway_to_backend", backendCommand.messageId)
        assert.equal(receipt.state, "rejected")
        assert.deepEqual(JSON.parse(receipt.resultJson).error, error)
        assert.equal(runtime.incomingCursor(route("desktop", "intervention"),
          "gateway_to_backend"), "1")
        assert.throws(() => runtime.publishAuthoritativeEvent(desktop, "forged-success",
          { type: "draft_edited", requestId: backendCommand.messageId,
            draftId: "draft-1", text: command.text }, [desktop]))
        assert.equal(appliedEvents, 0)
        runtime.close()
        const reopened = openGatewayTransport({ dbFile, backend })
        try {
          const stillRejected = reopened.incomingReceipt(route("desktop", "intervention"),
            "gateway_to_backend", backendCommand.messageId)
          assert.equal(stillRejected.state, "rejected")
          assert.equal(calls.length, 1, "SQLite reopening never redispatches edit")
        } finally {
          reopened.close()
        }
      })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
