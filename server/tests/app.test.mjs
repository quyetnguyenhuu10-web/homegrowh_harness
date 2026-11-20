import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { openServerApp } from "../dist/app.public.js"
import { loadServerConfig } from "../dist/config.public.js"
import { startServerMain } from "../runner/dist/main.public.js"

const principal = { userId: "user-1", clientId: "desktop" }
const mobile = { userId: "user-1", clientId: "mobile" }
const cancel = (conversationId = "conversation-1") => ({ method: "cancel", conversationId })
const edit = (text = "Updated draft") => ({
  method: "edit_draft", conversationId: "conversation-1", draftId: "draft-1", text,
})
const pause = () => ({ method: "pause", conversationId: "conversation-1", sendId: "send-1" })
const backendRejection = {
  source: "chat_workspace", operation: "edit_draft", type: "state_error",
  message: "Draft is no longer editable", data: [{ draftId: "draft-1" }],
  causes: [{
    source: "intervention_queue", operation: "edit", type: "state_error",
    message: "Not queued", data: [{ nativeCode: 41 }], causes: [],
  }],
}

async function backendFixture(handler = ({ request }, _req, res) => {
  const value = request.method === "edit_draft"
    ? { type: "intervention", id: request.draftId, conversationId: request.conversationId,
      text: request.text, status: "queued" }
    : { accepted: true, sendId: "send-1" }
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ value, error: null }))
}) {
  const calls = []
  const suffix = "/" + "b".repeat(48) + "/api"
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== suffix) {
      res.writeHead(404).end()
      return
    }
    let body = ""
    for await (const part of req) body += part.toString("utf8")
    const parsed = JSON.parse(body)
    calls.push(parsed)
    await handler(parsed, req, res)
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const bound = server.address()
  return {
    calls,
    apiUrl: `http://127.0.0.1:${bound.port}${suffix}`,
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function appOptions(dir, apiUrl, overrides = {}) {
  return {
    dbFile: join(dir, "gateway.sqlite"), streamEpoch: "epoch-1",
    backends: [{ backendId: "backend-1", apiUrl }],
    users: [{ userId: "user-1", clientIds: ["desktop", "mobile"],
      conversations: [{ conversationId: "conversation-1", backendId: "backend-1" }] }],
    ...overrides,
  }
}
async function fixture(run, handler) {
  const directory = mkdtempSync(join(tmpdir(), "hh-server-app-"))
  const backend = await backendFixture(handler)
  try { await run({ directory, backend, options: appOptions(directory, backend.apiUrl) }) }
  finally {
    await backend.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
async function drain(app, direction, n) {
  const claims = []
  for (let i = 0; i < n; i++) {
    const item = await app.dispatchOne(direction)
    assert.ok(item, `Expected ready item ${i + 1}/${n} for ${direction}`)
    claims.push(item)
  }
  assert.equal(await app.dispatchOne(direction), null)
  return claims
}

test("app config is server-owned; explicit dispatch honors Stop > edit > Pause", async () => {
  await fixture(async ({ backend, options }) => {
    const app = openServerApp(options)
    try {
      const inputs = [
        { requestId: "pause-1", command: pause() },
        { requestId: "edit-1", command: edit() },
        { requestId: "stop-1", command: cancel() },
      ]
      for (const input of inputs) {
        const queued = app.submit(principal, input)
        assert.equal(queued.status, "queued")
        assert.equal(typeof queued.sequence, "string")
      }
      assert.equal(backend.calls.length, 0)
      const appHops = await drain(app, "app_to_gateway", 3)
      assert.deepEqual(appHops.map(item => item.claim.priority), ["P0", "P1", "P2"])
      assert.equal(backend.calls.length, 0)
      const backendHops = await drain(app, "gateway_to_backend", 3)
      assert.deepEqual(backendHops.map(item => item.claim.priority), ["P0", "P1", "P2"])
      assert.deepEqual(backend.calls.map(call => call.request), [
        { method: "cancel", conversationId: "conversation-1" },
        { method: "edit_draft", conversationId: "conversation-1",
          draftId: "draft-1", text: "Updated draft" },
        { method: "pause", conversationId: "conversation-1", sendId: "send-1" },
      ])
      for (const input of inputs) {
        const receipt = app.readReceipt(principal, {
          conversationId: input.command.conversationId,
          method: input.command.method, requestId: input.requestId,
        })
        assert.equal(receipt.appIncoming.state, "applied")
        assert.equal(receipt.backendIncoming.state, "applied")
        assert.equal(receipt.backendOutbox.messageId, receipt.backendRequestId)
        assert.equal(receipt.backendIncoming.messageId, receipt.backendRequestId)
        assert.deepEqual(app.readReceipt(principal, input.requestId), receipt)
      }
      const stopReceipt = app.readReceipt(principal, {
        conversationId: "conversation-1", method: "cancel", requestId: "stop-1",
      })
      assert.deepEqual(JSON.parse(stopReceipt.backendIncoming.resultJson), {
        status: "accepted", accepted: true, sendId: "send-1",
      })
      assert.equal(JSON.stringify(stopReceipt).includes("finalized"), false)
    } finally { app.close() }
  })
})

test("untrusted owner, priority, other tenant, client and conversation fail BEFORE outbox", async () => {
  await fixture(async ({ backend, options }) => {
    assert.throws(() => openServerApp({ ...options, users: [
      ...options.users, { userId: "other", clientIds: ["remote"],
        conversations: [{ conversationId: "conversation-1", backendId: "backend-1" }] },
    ] }), error => error.type === "tenant_isolation_unavailable")
    const app = openServerApp(options)
    try {
      assert.throws(() => app.submit({ userId: "other", clientId: "desktop" }, {
        requestId: "x", command: cancel(),
      }), error => error.type === "permission_denied")
      assert.throws(() => app.submit({ userId: "user-1", clientId: "unauthorized" }, {
        requestId: "x", command: cancel(),
      }), error => error.type === "permission_denied")
      assert.throws(() => app.submit(principal, {
        requestId: "wrong-conversation", command: cancel("conversation-other"),
      }), error => error.type === "permission_denied")
      assert.throws(() => app.submit(principal, {
        requestId: "forged-owner", command: { ...cancel(), userId: "other" },
      }), error => error.type === "invalid_argument")
      assert.throws(() => app.submit(principal, {
        requestId: "forged-priority", command: { ...cancel(), priorityLane: "stop" },
      }), error => error.type === "invalid_argument")
      assert.throws(() => app.submit(principal, {
        requestId: "forged-route", command: { ...edit(), backendId: "backend-evil" },
      }), error => error.type === "invalid_argument")
      assert.throws(() => app.submit(principal, {
        requestId: "unsupported", command: { method: "send", conversationId: "conversation-1" },
      }), error => error.type === "invalid_argument",
      "Supported Send still requires a full, strictly validated input")
      assert.equal(app.readReceipt(principal, {
        conversationId: "conversation-1", method: "cancel", requestId: "unknown",
      }), null)
      assert.throws(() => app.readReceipt({ userId: "other", clientId: "mobile" }, {
        conversationId: "conversation-1", method: "cancel", requestId: "unknown",
      }), error => error.type === "permission_denied")
      assert.equal(backend.calls.length, 0)
      assert.equal(app.stats().queued, 0)
    } finally { app.close() }
  })
})

test("duplicate identity reuses same durable receipt, never resubmits after reopen", async () => {
  await fixture(async ({ backend, options }) => {
    let app = openServerApp(options)
    const input = { requestId: "edit-duplicate", command: edit() }
    try {
      const first = app.submit(principal, input)
      assert.equal(first.status, "queued")
      const duplicate = app.submit(principal, input)
      assert.equal(duplicate.status, "existing")
      assert.equal(duplicate.sequence, first.sequence)
      assert.throws(() => app.submit(principal, {
        requestId: "edit-duplicate", command: edit("DIFFERENT"),
      }), error => error.type === "duplicate_identity")
      await drain(app, "app_to_gateway", 1)
      await drain(app, "gateway_to_backend", 1)
      assert.equal(backend.calls.length, 1)
      const before = app.readReceipt(principal, {
        requestId: "edit-duplicate", conversationId: "conversation-1", method: "edit_draft",
      })
      assert.deepEqual(JSON.parse(before.backendIncoming.resultJson),
        { status: "applied", text: "Updated draft" })
      app.close()
      app = openServerApp(options)
      assert.equal(app.submit(principal, input).status, "existing")
      const recovered = app.readReceipt(principal, {
        requestId: "edit-duplicate", conversationId: "conversation-1", method: "edit_draft",
      })
      assert.deepEqual(recovered.backendIncoming, before.backendIncoming)
      assert.equal(await app.dispatchOne(), null)
      assert.equal(backend.calls.length, 1)
      // Different server-configured device cannot access desktop's durable ID.
      assert.equal(app.readReceipt(mobile, {
        requestId: "edit-duplicate", conversationId: "conversation-1", method: "edit_draft",
      }), null)
    } finally { app.close() }
  })
})

test("definitive edit rejection persists full nested HHError and cannot produce draft_edited", async () => {
  await fixture(async ({ backend, options }) => {
    let app = openServerApp(options)
    const input = { requestId: "rejected-edit", command: edit() }
    try {
      app.submit(principal, input)
      await drain(app, "app_to_gateway", 1)
      const dispatch = await app.dispatchOne("gateway_to_backend")
      assert.equal(dispatch.outcome, "rejected")
      const receipt = app.readReceipt(principal, {
        requestId: "rejected-edit", conversationId: "conversation-1", method: "edit_draft",
      })
      assert.equal(receipt.backendIncoming.state, "rejected")
      assert.deepEqual(JSON.parse(receipt.backendIncoming.resultJson),
        { status: "rejected", error: backendRejection })
      assert.equal(backend.calls.length, 1)
      assert.equal(await app.dispatchOne("backend_to_gateway"), null)
      assert.equal(await app.dispatchOne("gateway_to_app"), null)
      app.close()
      app = openServerApp(options)
      assert.equal(app.submit(principal, input).status, "existing")
      assert.deepEqual(JSON.parse(app.readReceipt(principal, {
        requestId: "rejected-edit", conversationId: "conversation-1", method: "edit_draft",
      }).backendIncoming.resultJson), { status: "rejected", error: backendRejection })
      assert.equal(backend.calls.length, 1)
    } finally { app.close() }
  }, (_body, _req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ value: null, error: backendRejection }))
  })
})

test("config requires explicit local file, bearer, one user and validates journal path", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-server-config-"))
  try {
    const filename = join(directory, "trusted.json")
    const trusted = appOptions(directory, `http://127.0.0.1:12345/${"a".repeat(48)}/api`)
    writeFileSync(filename, JSON.stringify(trusted), "utf8")
    const env = {
      HH_SERVER_CONFIG_FILE: filename,
      HH_SERVER_INTERNAL_TOKEN: "v0-strong-token-" + "x".repeat(48),
      HH_SERVER_PORT: "0",
    }
    const result = await loadServerConfig(env)
    assert.deepEqual(result.app, trusted)
    assert.equal(result.port, 0)
    assert.deepEqual(result.principal, principal)
    assert.equal(result.token, env.HH_SERVER_INTERNAL_TOKEN)
    await assert.rejects(loadServerConfig({ ...env, HH_SERVER_INTERNAL_TOKEN: "short" }),
      failure => failure.type === "invalid_argument"
        && !JSON.stringify(failure).includes(env.HH_SERVER_INTERNAL_TOKEN))
    await assert.rejects(loadServerConfig({ ...env, HH_SERVER_CONFIG_FILE: "./untrusted.json" }),
      failure => failure.type === "invalid_argument")
    await assert.rejects(loadServerConfig({ ...env, HH_SERVER_PORT: "65536" }),
      failure => failure.type === "invalid_argument")
    writeFileSync(filename, JSON.stringify({ ...trusted, users: [...trusted.users, {
      userId: "tenant-2", clientIds: ["device-2"],
      conversations: [{ conversationId: "conversation-2", backendId: "backend-1" }],
    }] }), "utf8")
    await assert.rejects(loadServerConfig(env),
      failure => failure.type === "tenant_isolation_unavailable")
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("CLI pump dispatches queued HTTP commands without blocking Stop behind slow edit", async () => {
  let releaseEdit
  const editGate = new Promise(resolve => { releaseEdit = resolve })
  await fixture(async ({ directory, backend, options }) => {
    const filename = join(directory, "service.json")
    writeFileSync(filename, JSON.stringify(options), "utf8")
    const token = "cli-secret-" + "z".repeat(48)
    const service = await startServerMain({
      HH_SERVER_CONFIG_FILE: filename,
      HH_SERVER_INTERNAL_TOKEN: token,
      HH_SERVER_PORT: "0",
    })
    const endpoint = new URL("/v1/commands", service.url)
    const send = async (requestId, command) => {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, command }),
      })
      assert.ok(response.status === 200 || response.status === 202)
      return response.json()
    }
    const until = async predicate => {
      for (let attempt = 0; attempt < 160; attempt++) {
        if (predicate()) return
        await sleep(20)
      }
      assert.fail("CLI pump did not make required progress within bounded test window")
    }
    try {
      const queued = await send("cli-edit", edit("slow edit"))
      assert.equal(queued.status, "queued")
      await until(() => backend.calls.some(call => call.request.method === "edit_draft"))
      // The HTTP handler must have returned admission while the backend's
      // edit request is still blocked, and Stop gets independent P0 capacity.
      const stop = await send("cli-stop", cancel())
      assert.equal(stop.status, "queued")
      await until(() => backend.calls.some(call => call.request.method === "cancel"))
      // The backend records a request before its HTTP response is journaled.
      // Wait for the real applied receipt while the edit remains blocked.
      await until(() => service.app.readReceipt(principal, {
        conversationId: "conversation-1", method: "cancel", requestId: "cli-stop",
      })?.backendIncoming?.state === "applied")
      const beforeRelease = service.app.readReceipt(principal, {
        conversationId: "conversation-1", method: "cancel", requestId: "cli-stop",
      })
      assert.equal(beforeRelease.backendIncoming?.state ?? null, "applied")
      assert.deepEqual(JSON.parse(beforeRelease.backendIncoming.resultJson), {
        status: "accepted", accepted: true, sendId: "send-1",
      })
      assert.equal(backend.calls.length, 2)
      releaseEdit()
      await until(() => service.app.readReceipt(principal, {
        conversationId: "conversation-1", method: "edit_draft", requestId: "cli-edit",
      })?.backendIncoming?.state === "applied")
      assert.equal(service.stats().fatal, false)
    } finally {
      releaseEdit()
      await service.close()
    }
  }, async ({ request }, _req, res) => {
    if (request.method === "edit_draft") await editGate
    const value = request.method === "edit_draft"
      ? { type: "intervention", id: request.draftId,
        conversationId: request.conversationId, text: request.text, status: "queued" }
      : { accepted: true, sendId: "send-1" }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ value, error: null }))
  })
})
