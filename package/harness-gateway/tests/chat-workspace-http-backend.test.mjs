import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  ChatWorkspaceHttpFault, classifyChatWorkspaceHttpFailure,
  createChatWorkspaceHttpBackendPort,
} from "../dist/chat_workspace_http_backend.public.js"
import { openGatewayTransport } from "../dist/gateway.public.js"

const token = "f".repeat(48)
const route = {
  userId: "authorized-user", conversationId: "conv-1",
  clientId: "desktop", backendId: "real-backend", streamEpoch: "run-1",
  priorityLane: "intervention",
}
const edit = (requestId = "edit-1", text = "New draft text") => ({
  userId: route.userId, requestId, conversationId: route.conversationId,
  draftId: "draft-1", text,
})
const pause = (requestId = "pause-1") => ({
  userId: route.userId, requestId, conversationId: route.conversationId, sendId: "send-1",
})
const cancel = (requestId = "cancel-1") => ({
  userId: route.userId, requestId, conversationId: route.conversationId,
})
const queueDraft = (requestId = "queue-1", text = "Native Draft ✅") => ({
  userId: route.userId, requestId, conversationId: route.conversationId,
  input: { id: "draft-queued-1", conversationId: route.conversationId, text },
})
const removeDraft = (requestId = "remove-1", draftId = "draft-queued-1") => ({
  userId: route.userId, requestId, conversationId: route.conversationId, draftId,
})

const confirmedDraft = input => ({
  type: "intervention", id: input.draftId, conversationId: input.conversationId,
  text: input.text, status: "queued",
})

function reply(res, value, error = null, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" })
  res.end(JSON.stringify({ value, error }))
}

function backendError(operation, message = "backend rejected") {
  return {
    source: "chat_workspace", operation, type: "state_error", message,
    data: [{ conversationId: "conv-1", detail: "preserve this" }],
    causes: [{
      source: "session_runtime", operation: "request", type: "dependency_error",
      message: "Original nested failure", data: [{ code: 41 }], causes: [],
    }],
  }
}

async function serve(handler, run) {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ""
    try {
      for await (const piece of req) raw += piece.toString("utf8")
    } catch {
      return
    }
    let body
    try { body = JSON.parse(raw) }
    catch { res.writeHead(400).end(); return }
    requests.push({ url: req.url, method: req.method, headers: req.headers, body })
    try { await handler(body, req, res, requests) }
    catch {
      if (!res.writableEnded && !res.destroyed) res.writeHead(500).end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const apiUrl = `http://127.0.0.1:${address.port}/${token}/api`
  try { await run({ apiUrl, requests, server }) }
  finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

function checkFault(type) {
  return error => {
    assert.equal(error.type, type)
    assert.equal(error.source, "chat_workspace_http_backend")
    assert.ok(Array.isArray(error.data))
    assert.ok(Array.isArray(error.causes))
    return true
  }
}

test("real Chat Workspace POST /api exact body and authoritative edit/pause/cancel receipts", async () => {
  const intended = edit()
  await serve(({ request }, _req, res) => {
    if (request.method === "edit_draft") reply(res, confirmedDraft(intended))
    else reply(res, { accepted: true, sendId: "send-1" })
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    assert.deepEqual(await backend.editDraft(intended), { status: "applied", text: intended.text })
    assert.deepEqual(await backend.pause(pause()), { accepted: true, sendId: "send-1" })
    assert.deepEqual(await backend.cancel(cancel()), { accepted: true, sendId: "send-1" })
    assert.equal(requests.length, 3)
    assert.deepEqual(requests.map(request => request.body), [
      { request: { method: "edit_draft", conversationId: "conv-1",
        draftId: "draft-1", text: "New draft text" } },
      { request: { method: "pause", conversationId: "conv-1", sendId: "send-1" } },
      { request: { method: "cancel", conversationId: "conv-1" } },
    ])
    for (const request of requests) {
      assert.equal(request.url, `/${token}/api`)
      assert.equal(request.method, "POST")
      assert.match(request.headers["content-type"], /application\/json/)
      assert.equal(request.headers.authorization, undefined)
    }
  })
})

test("native queue_draft/remove_draft uses exact POST /api payload, strict replies and managed owner header", async () => {
  const ownerToken = "a".repeat(64)
  await serve(({ request }, req, res) => {
    if (req.headers["x-hh-gateway-owner"] !== ownerToken)
      return res.writeHead(403).end()
    if (request.method === "queue_draft") reply(res, {
      type: "intervention", status: "queued", ...request.input,
    })
    else if (request.method === "remove_draft") reply(res, { removed: true })
    else res.writeHead(404).end()
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl, ownerToken })
    const queued = await backend.queueDraft(queueDraft())
    assert.deepEqual(queued, { type: "intervention", status: "queued",
      id: "draft-queued-1", conversationId: "conv-1", text: "Native Draft ✅" })
    assert.deepEqual(await backend.removeDraft(removeDraft()), { removed: true })
    assert.equal(requests.length, 2)
    assert.deepEqual(requests.map(value => value.body), [
      { request: { method: "queue_draft", input: queueDraft().input } },
      { request: { method: "remove_draft", conversationId: "conv-1",
        draftId: "draft-queued-1" } },
    ])
    assert.ok(requests.every(item => item.method === "POST" &&
      item.headers["x-hh-gateway-owner"] === ownerToken))
    assert.ok(requests.every(item => !JSON.stringify(item.body).includes(ownerToken)))
  })
})

test("native queue/remove reply mismatch is unknown, never proof of queued/removed", async () => {
  const bogus = [
    { method: "queue_draft", value: { type: "intervention", status: "queued",
      id: "wrong", conversationId: "conv-1", text: "Native Draft ✅" } },
    { method: "queue_draft", value: { type: "intervention", status: "submitting",
      id: "draft-queued-1", conversationId: "conv-1", text: "Native Draft ✅" } },
    { method: "queue_draft", value: { type: "intervention", status: "queued",
      id: "draft-queued-1", conversationId: "foreign", text: "Native Draft ✅" } },
    { method: "queue_draft", value: { type: "intervention", status: "queued",
      id: "draft-queued-1", conversationId: "conv-1", text: "changed" } },
    { method: "queue_draft", value: { type: "intervention", status: "queued",
      id: "draft-queued-1", conversationId: "conv-1", text: "Native Draft ✅", extra: true } },
    { method: "remove_draft", value: { removed: false } },
    { method: "remove_draft", value: { removed: true, unexpected: 1 } },
    { method: "remove_draft", value: { status: "removed" } },
  ]
  await serve((_payload, _req, res, requests) => reply(res, bogus[requests.length - 1].value),
    async ({ apiUrl, requests }) => {
      const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
      for (const [index, attempt] of bogus.entries()) {
        const request = attempt.method === "queue_draft" ? queueDraft("bad-" + index)
          : removeDraft("bad-" + index)
        await assert.rejects(backend[attempt.method === "queue_draft" ? "queueDraft" : "removeDraft"](request),
          error => error.type === "unknown_outcome")
      }
      assert.equal(requests.length, bogus.length)
    })
})

test("Draft validation prevents malformed identity, UTF-8 overflow and rich fields before HTTP", async () => {
  await serve((_payload, _req, res) => reply(res, { removed: true }),
    async ({ apiUrl, requests }) => {
      const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
      for (const invalid of [
        { ...queueDraft(), input: { ...queueDraft().input, text: " " } },
        { ...queueDraft(), input: { ...queueDraft().input, text: "x".repeat(65537) } },
        { ...queueDraft(), input: { ...queueDraft().input, text: "\ud800" } },
        { ...queueDraft(), input: { ...queueDraft().input, id: "á".repeat(129) } },
        { ...queueDraft(), input: { ...queueDraft().input, id: "x\0" } },
        { ...queueDraft(), input: { ...queueDraft().input, conversationId: "foreign" } },
        { ...queueDraft(), input: { ...queueDraft().input, items: {} } },
        { ...queueDraft(), input: { ...queueDraft().input, images: [] } },
        { ...queueDraft(), input: { ...queueDraft().input, mcpMentions: [] } },
        { ...queueDraft(), input: { ...queueDraft().input, type: "send" } },
      ]) await assert.rejects(backend.queueDraft(invalid), checkFault("invalid_argument"))
      for (const invalid of ["", "\ud800", "x\0y", "🚀".repeat(65)])
        await assert.rejects(backend.removeDraft(removeDraft("invalid", invalid)),
          checkFault("invalid_argument"))
      assert.equal(requests.length, 0)
    })
})

test("native Draft backend errors and disconnect remain ambiguous, without automatic retry", async () => {
  const error = backendError("queue_draft", "No active Session accepting drafts")
  await serve((_payload, _req, res, requests) => {
    if (requests.length === 1) reply(res, null, error)
    else res.destroy()
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl, timeoutMs: 200 })
    await assert.rejects(backend.queueDraft(queueDraft("no-session")), issue => {
      assert.deepEqual(issue, error)
      assert.notEqual(classifyChatWorkspaceHttpFailure(issue).kind, "definitive_rejection",
        "Native Draft state error is not sufficient negative business proof")
      return true
    })
    await assert.rejects(backend.removeDraft(removeDraft("lost-reply")),
      issue => issue.type === "unknown_outcome")
    assert.equal(requests.length, 2)
  })
})

test("native Draft HTTP disconnect after dispatch persists processing across SQLite reopen with no replay", async () => {
  for (const [index, method] of ["queue_draft", "remove_draft"].entries()) {
    const directory = mkdtempSync(join(tmpdir(), "hh-draft-unknown-"))
    try {
      await serve((_payload, req) => req.socket.destroy(), async ({ apiUrl, requests }) => {
        const dbFile = join(directory, "draft.sqlite")
        const backend = createChatWorkspaceHttpBackendPort({ apiUrl, timeoutMs: 200 })
        let gateway = openGatewayTransport({ dbFile, backend })
        try {
          const command = method === "queue_draft"
            ? { method, conversationId: "conv-1", input: queueDraft().input }
            : { method, conversationId: "conv-1", draftId: "draft-queued-1" }
          const first = gateway.publishClientCommand(route, "draft-outer-" + index, command)
          await gateway.receiveClientCommand(route, first)
          const forwarded = gateway.replayOutgoing(route, "gateway_to_backend", "0").events[0]
          await assert.rejects(gateway.receiveBackendCommand(route, forwarded),
            issue => issue.type === "unknown_outcome")
          assert.equal(gateway.incomingReceipt(route,
            "gateway_to_backend", forwarded.messageId).state, "processing")
          assert.equal(requests.length, 1)
          gateway.close()
          gateway = openGatewayTransport({ dbFile, backend })
          const result = await gateway.receiveBackendCommand(route, forwarded)
          assert.equal(result.unresolved.state, "processing")
          assert.equal(result.cursor, "0")
          assert.equal(requests.length, 1, "No blind HTTP reissue after loss of native ACK")
        } finally { gateway.close() }
      })
    } finally { rmSync(directory, { force: true, recursive: true }) }
  }
})

test("managed HTTP adapter includes server-only owner capability on every mutation, never in body", async () => {
  const ownerToken = "a".repeat(64)
  await serve(({ request }, req, res) => {
    if (req.headers["x-hh-gateway-owner"] !== ownerToken) {
      res.writeHead(403).end()
      return
    }
    if (request.method === "edit_draft") reply(res, confirmedDraft(edit()))
    else if (request.method === "send") reply(res, { accepted: true, sendId: request.input.id })
    else reply(res, { accepted: true, sendId: "send-1" })
  }, async ({ apiUrl, requests }) => {
    const managed = createChatWorkspaceHttpBackendPort({ apiUrl, ownerToken })
    assert.deepEqual(await managed.editDraft(edit()), {
      status: "applied", text: edit().text,
    })
    assert.deepEqual(await managed.pause(pause()), { accepted: true, sendId: "send-1" })
    assert.deepEqual(await managed.cancel(cancel()), { accepted: true, sendId: "send-1" })
    assert.deepEqual(await managed.send(textSend()), { accepted: true, sendId: "send-v0-1" })
    assert.equal(requests.length, 4)
    assert.ok(requests.every(item => item.headers["x-hh-gateway-owner"] === ownerToken))
    assert.ok(requests.every(item => !JSON.stringify(item.body).includes(ownerToken)))
    assert.ok(requests.every(item => item.headers.authorization === undefined))

    const unguarded = createChatWorkspaceHttpBackendPort({ apiUrl })
    await assert.rejects(unguarded.cancel(cancel("bypass")), issue =>
      issue.type === "unknown_outcome" && issue.data[0].status_code === 403
        && !JSON.stringify(issue).includes(ownerToken))
    assert.equal(requests.length, 5)
    assert.equal(requests.at(-1).headers["x-hh-gateway-owner"], undefined)
  })
})

test("managed owner capability is strict and cannot be inferred or silently downgraded", async () => {
  await serve((_body, _req, res) => reply(res, { accepted: true, sendId: "send-1" }),
    async ({ apiUrl, requests }) => {
      for (const ownerToken of ["", "a".repeat(63), "A".repeat(64),
        "g".repeat(64), "a".repeat(65), "a".repeat(32) + "\n"]) {
        assert.throws(() => createChatWorkspaceHttpBackendPort({
          apiUrl, ownerToken,
        }), issue => issue.type === "invalid_argument")
      }
      assert.equal(requests.length, 0)
    })
})

test("backend Result.error is thrown unchanged, including nested HHError and HTTP 200", async () => {
  const original = backendError("edit_draft", "Draft is no longer editable")
  await serve((_body, _req, res) => reply(res, null, original), async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    await assert.rejects(backend.editDraft(edit()), error => {
      assert.deepEqual(error, original)
      assert.equal(error.causes[0].data[0].code, 41)
      return true
    })
    assert.equal(requests.length, 1)
  })
})

test("HTTP Result.error provenance: definitive edit rejection retains original HHError", async () => {
  const rejected = backendError("edit_draft", "Draft is no longer editable")
  const preflight = {
    ...backendError("edit_draft", "Draft Session is no longer accepting changes"),
    source: "desktop", type: "protocol_error",
  }
  const validation = {
    ...backendError("edit_draft", "Draft text must be nonempty"),
    type: "validation_error",
  }
  const replies = [rejected, preflight, validation]
  await serve((_body, _req, res, requests) => reply(res, null, replies[requests.length - 1]),
    async ({ apiUrl, requests }) => {
      const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
      for (let i = 0; i < replies.length; i++) {
        await assert.rejects(backend.editDraft(edit("reject-" + i)), error => {
          assert.deepEqual(error, replies[i])
          const classified = classifyChatWorkspaceHttpFailure(error)
          assert.equal(classified.kind, "definitive_rejection")
          assert.strictEqual(classified.error, error)
          assert.deepEqual(classified.error.causes[0].data[0], { code: 41 })
          return true
        })
      }
      assert.equal(requests.length, replies.length)
    })
})

test("other server Result.errors remain classified without inferring unapplied side effects", async () => {
  const serverFailure = { ...backendError("edit_draft", "Failure after queue changed"),
    type: "dependency_error" }
  await serve((_body, _req, res) => reply(res, null, serverFailure),
    async ({ apiUrl, requests }) => {
      const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
      await assert.rejects(backend.editDraft(edit()), error => {
        const classified = classifyChatWorkspaceHttpFailure(error)
        assert.equal(classified.kind, "backend_result_error")
        assert.strictEqual(classified.error, error)
        return true
      })
      assert.equal(requests.length, 1)
    })
  // A structurally identical error thrown by another source has NO provenance.
  assert.equal(classifyChatWorkspaceHttpFailure(serverFailure).kind, "other")
  assert.equal(classifyChatWorkspaceHttpFailure({ ...serverFailure }).kind, "other")
})

test("network loss remains unknown and cannot be forged into a server rejection", async () => {
  await serve((_body, req) => req.socket.destroy(), async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl, timeoutMs: 200 })
    await assert.rejects(backend.editDraft(edit()), error => {
      const classified = classifyChatWorkspaceHttpFailure(error)
      assert.equal(classified.kind, "unknown_outcome")
      assert.strictEqual(classified.error, error)
      return true
    })
    assert.equal(requests.length, 1)
  })
  assert.equal(classifyChatWorkspaceHttpFailure(
    new ChatWorkspaceHttpFault("edit_draft", "invalid_argument", "Invalid input")).kind, "other")
})

test("non-2xx replies cannot prove Native rejection, including forged HHError envelopes", async () => {
  const original = backendError("cancel")
  await serve((_body, _req, res, requests) => {
    if (requests.length === 1) reply(res, null, original, 422)
    else if (requests.length === 2) reply(res, { accepted: true, sendId: "send-1" }, null, 503)
    else reply(res, null, backendError("edit_draft"), 403)
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    await assert.rejects(backend.cancel(cancel("error")), error => {
      checkFault("unknown_outcome")(error)
      assert.equal(error.data[0].status_code, 422)
      assert.equal(classifyChatWorkspaceHttpFailure(error).kind, "unknown_outcome")
      return true
    })
    await assert.rejects(backend.cancel(cancel("http")), error => {
      checkFault("unknown_outcome")(error)
      assert.equal(error.data[0].status_code, 503)
      assert.equal(error.data[0].requestId, "http")
      return true
    })
    await assert.rejects(backend.editDraft(edit("guard")), error => {
      checkFault("unknown_outcome")(error)
      assert.equal(error.data[0].status_code, 403)
      assert.equal(classifyChatWorkspaceHttpFailure(error).kind, "unknown_outcome")
      return true
    })
    assert.equal(requests.length, 3, "Never retry or downgrade a failed owner guard")
  })
})

test("edit response must match all accepted fields; mismatches keep unknown outcome", async () => {
  const input = edit()
  const variants = [
    { ...confirmedDraft(input), id: "other" },
    { ...confirmedDraft(input), conversationId: "other" },
    { ...confirmedDraft(input), text: "stale text" },
    { ...confirmedDraft(input), status: "submitting" },
    { ...confirmedDraft(input), type: "ordinary" },
    { accepted: true, sendId: "send-1" },
  ]
  await serve((_body, _req, res, requests) => {
    reply(res, variants[requests.length - 1])
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    for (const [index] of variants.entries()) {
      await assert.rejects(backend.editDraft(edit("mismatch-" + index)),
        checkFault("unknown_outcome"))
    }
    assert.equal(requests.length, variants.length)
  })
})

test("pause and cancel accepted are NOT paused/stopped proof; wrong sendId fails closed", async () => {
  await serve(({ request }, _req, res) => {
    if (request.method === "pause") reply(res, { accepted: true, sendId: "other-send" })
    else reply(res, { accepted: false, reason: "no active Session" })
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    await assert.rejects(backend.pause(pause()), checkFault("unknown_outcome"))
    assert.deepEqual(await backend.cancel(cancel()),
      { accepted: false, reason: "no active Session" })
    assert.equal(requests.length, 2)
  })
})

test("malformed HTTP responses remain ambiguous irrespective of status", async () => {
  await serve((_body, _req, res, requests) => {
    const index = requests.length
    if (index === 1) reply(res, true, undefined)
    else if (index === 2) res.writeHead(200).end("{not-json")
    else if (index === 3) res.writeHead(200).end(JSON.stringify({ accepted: true }))
    else res.writeHead(502).end("bad-gateway")
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    await assert.rejects(backend.cancel(cancel("a")), checkFault("unknown_outcome"))
    await assert.rejects(backend.cancel(cancel("b")), checkFault("unknown_outcome"))
    await assert.rejects(backend.cancel(cancel("c")), checkFault("unknown_outcome"))
    await assert.rejects(backend.cancel(cancel("d")), checkFault("unknown_outcome"))
    assert.equal(requests.length, 4)
  })
})

test("unexpected disconnect after server receives command stays ambiguous; zero retries", async () => {
  await serve((_body, req, _res) => {
    req.socket.destroy()
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl, timeoutMs: 500 })
    await assert.rejects(backend.editDraft(edit()), error => {
      checkFault("unknown_outcome")(error)
      assert.equal(error.operation, "edit_draft")
      assert.ok(error.causes.length >= 1)
      return true
    })
    assert.equal(requests.length, 1)
  })
})

test("timeout aborts one dispatched command without retransmission", async () => {
  await serve(() => new Promise(resolve => setTimeout(resolve, 180)), async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl, timeoutMs: 35 })
    const started = performance.now()
    await assert.rejects(backend.cancel(cancel()), error => {
      checkFault("unknown_outcome")(error)
      assert.equal(error.data[0].reason, "timeout")
      return true
    })
    assert.ok(performance.now() - started < 1000)
    assert.equal(requests.length, 1)
  })
})

test("aborted-before-send dispatches nothing, aborted-after-send stays unresolved", async () => {
  let wake
  const entered = new Promise(resolve => { wake = resolve })
  await serve(() => { wake(); return new Promise(resolve => setTimeout(resolve, 200)) },
    async ({ apiUrl, requests }) => {
      const before = new AbortController()
      before.abort()
      const neverSent = createChatWorkspaceHttpBackendPort({ apiUrl, signal: before.signal })
      await assert.rejects(neverSent.cancel(cancel("before")),
        checkFault("cancelled_before_dispatch"))
      assert.equal(requests.length, 0)

      const during = new AbortController()
      const backend = createChatWorkspaceHttpBackendPort({ apiUrl, signal: during.signal })
      const inflight = backend.cancel(cancel("during"))
      await entered
      during.abort()
      await assert.rejects(inflight, error => {
        checkFault("unknown_outcome")(error)
        assert.equal(error.data[0].reason, "aborted")
        return true
      })
      assert.equal(requests.length, 1)
    })
})

test("two HTTP commands may run concurrently; each dispatched once", async () => {
  let firstRelease
  const firstGate = new Promise(resolve => { firstRelease = resolve })
  let signalFirst
  const firstSeen = new Promise(resolve => { signalFirst = resolve })
  await serve(async ({ request }, _req, res) => {
    if (request.method === "edit_draft" && request.text === "FIRST") {
      signalFirst()
      await firstGate
    }
    reply(res, confirmedDraft({ draftId: request.draftId,
      conversationId: request.conversationId, text: request.text }))
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    const first = backend.editDraft(edit("first", "FIRST"))
    await firstSeen
    assert.deepEqual(await backend.editDraft(edit("second", "SECOND")),
      { status: "applied", text: "SECOND" })
    assert.equal(requests.length, 2)
    firstRelease()
    assert.deepEqual(await first, { status: "applied", text: "FIRST" })
  })
})

test("trusted configuration blocks nonloopback, credentials, query and missing bearer", async () => {
  const rejected = [
    "http://localhost:1234/" + token + "/api",
    "http://192.168.0.5:1234/" + token + "/api",
    "https://127.0.0.1:1234/" + token + "/api",
    "http://127.0.0.1:1234/api",
    "http://user:password@127.0.0.1:1234/" + token + "/api",
    "http://127.0.0.1:1234/" + token + "/api?token=leak",
    "http://127.0.0.1:1234/" + token + "/api#fragment",
  ]
  for (const apiUrl of rejected) {
    assert.throws(() => createChatWorkspaceHttpBackendPort({ apiUrl }),
      error => {
        assert.ok(error instanceof ChatWorkspaceHttpFault)
        assert.equal(error.type, "invalid_argument")
        assert.equal(JSON.stringify(error.data).includes(token), false)
        return true
      })
  }
  assert.throws(() => createChatWorkspaceHttpBackendPort({
    apiUrl: `http://127.0.0.1:1234/${token}/api`, timeoutMs: 0,
  }), checkFault("invalid_argument"))
})

test("injected fetch that ignores AbortSignal still fails fast and is called once", async () => {
  let calls = 0
  const apiUrl = `http://127.0.0.1:12345/${token}/api`
  const port = createChatWorkspaceHttpBackendPort({
    apiUrl, timeoutMs: 20,
    fetchImpl: async (_url, init) => {
      calls++
      assert.equal(init.method, "POST")
      return new Promise(() => {})
    },
  })
  await assert.rejects(port.cancel(cancel()), checkFault("unknown_outcome"))
  assert.equal(calls, 1)
})

test("Gateway journal retains processing/unresolved on HTTP disconnect; no blind replay", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-http-gateway-"))
  await serve((_body, req) => req.socket.destroy(), async ({ apiUrl, requests }) => {
    let gateway
    const dbFile = join(directory, "sequence.sqlite")
    try {
      gateway = openGatewayTransport({
        dbFile, backend: createChatWorkspaceHttpBackendPort({ apiUrl, timeoutMs: 300 }),
        classifyBackendFailure: classifyChatWorkspaceHttpFailure,
      })
      const incoming = gateway.publishClientCommand(route, "external-edit", {
        method: "edit_draft", conversationId: "conv-1", draftId: "draft-1", text: "edit",
      })
      await gateway.receiveClientCommand(route, incoming)
      const forwarded = gateway.replayOutgoing(route, "gateway_to_backend", "0").events[0]
      await assert.rejects(gateway.receiveBackendCommand(route, forwarded),
        checkFault("unknown_outcome"))
      assert.equal(requests.length, 1)
      assert.equal(gateway.incomingReceipt(route,
        "gateway_to_backend", forwarded.messageId).state, "processing")
      gateway.close()
      gateway = openGatewayTransport({
        dbFile, backend: createChatWorkspaceHttpBackendPort({ apiUrl }),
        classifyBackendFailure: classifyChatWorkspaceHttpFailure,
      })
      const result = await gateway.receiveBackendCommand(route, forwarded)
      assert.equal(result.unresolved.state, "processing")
      assert.equal(result.cursor, "0")
      assert.equal(requests.length, 1)
    } finally {
      gateway?.close()
    }
  })
  rmSync(directory, { force: true, recursive: true })
})

test("definitive HTTP edit rejection settles as durable rejected with full HHError and advances cursor", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-rejected-edit-gap-"))
  const rejection = backendError("edit_draft", "Draft is no longer editable")
  try {
    await serve(({ request }, _req, res) => {
      if (request.text === "new draft") reply(res, null, rejection)
      else reply(res, confirmedDraft(request))
    },
      async ({ apiUrl, requests }) => {
        let gateway = openGatewayTransport({
          dbFile: join(directory, "journal.sqlite"),
          backend: createChatWorkspaceHttpBackendPort({ apiUrl }),
          classifyBackendFailure: classifyChatWorkspaceHttpFailure,
        })
        try {
          const packet = gateway.publishClientCommand(route, "rejected-edit-id", {
            method: "edit_draft", conversationId: "conv-1",
            draftId: "draft-1", text: "new draft",
          })
          await gateway.receiveClientCommand(route, packet)
          const forwarded = gateway.replayOutgoing(route, "gateway_to_backend", "0").events[0]
          const progress = await gateway.receiveBackendCommand(route, forwarded)
          assert.equal(progress.settled.length, 1)
          assert.equal(progress.settled[0].state, "rejected")
          assert.equal(progress.unresolved, null)
          assert.equal(progress.cursor, "1")
          const persisted = JSON.parse(progress.settled[0].resultJson)
          assert.deepEqual(persisted, { status: "rejected", error: rejection })
          assert.deepEqual(Object.keys(persisted.error).sort(),
            ["source", "operation", "type", "message", "data", "causes"].sort())
          assert.equal(persisted.error.causes[0].data[0].code, 41)
          assert.deepEqual(
            JSON.parse(gateway.incomingReceipt(route, "gateway_to_backend",
              forwarded.messageId).resultJson), persisted)

          // Backend rejects one command; the next sequenced edit must no
          // longer be blocked behind the definitive rejection.
          const second = gateway.publishClientCommand(route, "accepted-next", {
            method: "edit_draft", conversationId: "conv-1",
            draftId: "draft-1", text: "accepted draft",
          })
          await gateway.receiveClientCommand(route, second)
          const accepted = gateway.replayOutgoing(route, "gateway_to_backend", "1").events[0]
          const done = await gateway.receiveBackendCommand(route, accepted)
          assert.equal(done.settled.length, 1)
          assert.equal(done.settled[0].state, "applied")
          assert.equal(done.cursor, "2")
          assert.equal(requests.length, 2)

          const fake = gateway.publishBackendEvent(route, "forged-apply", {
            type: "draft_edited", requestId: forwarded.messageId,
            draftId: "draft-1", text: "new draft",
          })
          await assert.rejects(gateway.receiveBackendEvent(route, fake, [route]),
            error => error.type === "missing_backend_proof")
          assert.equal(gateway.incomingCursor(route, "backend_to_gateway"), "0")
          assert.equal(gateway.replayOutgoing(route, "gateway_to_app", "0").events.length, 0)

          gateway.close()
          gateway = openGatewayTransport({
            dbFile: join(directory, "journal.sqlite"),
            backend: createChatWorkspaceHttpBackendPort({ apiUrl }),
            classifyBackendFailure: classifyChatWorkspaceHttpFailure,
          })
          assert.equal(gateway.incomingCursor(route, "gateway_to_backend"), "2")
          assert.deepEqual(
            JSON.parse(gateway.incomingReceipt(route, "gateway_to_backend",
              forwarded.messageId).resultJson), persisted)
          const duplicate = await gateway.receiveBackendCommand(route, forwarded)
          assert.equal(duplicate.stage, "duplicate")
          assert.equal(duplicate.settled.length, 0)
          assert.equal(duplicate.cursor, "2")
          assert.equal((await gateway.receiveBackendCommand(route, accepted)).stage, "duplicate")
          assert.equal(requests.length, 2)
        } finally { gateway.close() }
      })
  } finally { rmSync(directory, { force: true, recursive: true }) }
})

test("HTTP Result.error without pre-apply proof remains unresolved even with classifier", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-unresolved-post-apply-"))
  const ambiguous = { ...backendError("edit_draft", "Backend may have applied edit"),
    type: "dependency_error" }
  try {
    await serve((_body, _req, res) => reply(res, null, ambiguous),
      async ({ apiUrl, requests }) => {
        let gateway = openGatewayTransport({
          dbFile: join(directory, "journal.sqlite"),
          backend: createChatWorkspaceHttpBackendPort({ apiUrl }),
          classifyBackendFailure: classifyChatWorkspaceHttpFailure,
        })
        try {
          const packet = gateway.publishClientCommand(route, "post-apply-error", {
            method: "edit_draft", conversationId: "conv-1",
            draftId: "draft-1", text: "may have been applied",
          })
          await gateway.receiveClientCommand(route, packet)
          const forwarded = gateway.replayOutgoing(route, "gateway_to_backend", "0").events[0]
          await assert.rejects(gateway.receiveBackendCommand(route, forwarded),
            error => classifyChatWorkspaceHttpFailure(error).kind === "backend_result_error")
          assert.equal(gateway.incomingCursor(route, "gateway_to_backend"), "0")
          assert.equal(gateway.incomingReceipt(route, "gateway_to_backend",
            forwarded.messageId).state, "processing")
          gateway.close()
          gateway = openGatewayTransport({
            dbFile: join(directory, "journal.sqlite"),
            backend: createChatWorkspaceHttpBackendPort({ apiUrl }),
            classifyBackendFailure: classifyChatWorkspaceHttpFailure,
          })
          const next = await gateway.receiveBackendCommand(route, forwarded)
          assert.equal(next.unresolved.state, "processing")
          assert.equal(requests.length, 1)
        } finally { gateway.close() }
      })
  } finally { rmSync(directory, { force: true, recursive: true }) }
})

const textSend = (id = "send-v0-1", text = "Xin chào 👋\nTiếp tục") => ({
  userId: route.userId, requestId: "outer-gateway-request-1",
  conversationId: route.conversationId,
  input: { type: "send", id, conversationId: route.conversationId, text,
    items: { model_id: "model/gpt", access: "internet_client" } },
})

test("native Send POST keeps original input.id, exact text-only DesktopRequest and distinct outer requestId", async () => {
  const input = textSend()
  await serve(({ request }, _req, res) => {
    assert.equal(request.method, "send")
    reply(res, { accepted: true, sendId: request.input.id })
  }, async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
    assert.deepEqual(await backend.send(input), { accepted: true, sendId: input.input.id })
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].body, { request: { method: "send", input: input.input } })
    assert.equal(requests[0].url, `/${token}/api`)
    assert.equal(requests[0].headers.authorization, undefined)
    assert.equal(JSON.stringify(requests[0].body).includes(input.requestId), false)
    assert.equal(JSON.stringify(requests[0].body).includes(input.userId), false)
  })
})

test("Send denial is a rejection; missing/mismatched sendId is unresolved (never finalization)", async () => {
  const variants = [
    { accepted: false, sendId: "send-v0-1", reason: "busy" },
    { accepted: false, sendId: "send-v0-1" },
    { accepted: true, sendId: "wrong-send-id" },
    { accepted: false, sendId: "wrong-send-id" },
    { accepted: true },
    { accepted: "true", sendId: "send-v0-1" },
    { status: "finalized", sendId: "send-v0-1" },
  ]
  await serve((_body, _req, res, requests) => reply(res, variants[requests.length - 1]),
    async ({ apiUrl, requests }) => {
      const backend = createChatWorkspaceHttpBackendPort({ apiUrl })
      assert.deepEqual(await backend.send(textSend()),
        { accepted: false, sendId: "send-v0-1", reason: "busy" })
      assert.deepEqual(await backend.send(textSend()),
        { accepted: false, sendId: "send-v0-1" })
      for (let index = 2; index < variants.length; index++) {
        await assert.rejects(backend.send(textSend()), checkFault("unknown_outcome"))
      }
      assert.equal(requests.length, variants.length)
    })
})

test("Send adapter rejects rich or invalid input BEFORE HTTP and never replays a lost native reply", async () => {
  const base = textSend()
  const invalid = [
    { ...base, input: { ...base.input, images: [] } },
    { ...base, input: { ...base.input, mcpMentions: [] } },
    { ...base, input: { ...base.input, items: { ...base.input.items, reasoning_effort: "high" } } },
    { ...base, input: { ...base.input, items: { model_id: "model/gpt" } } },
    { ...base, input: { ...base.input, text: " " } },
    { ...base, input: { ...base.input, text: "x".repeat(32769) } },
    { ...base, input: { ...base.input, text: "bad\ud800surrogate" } },
    { ...base, input: { ...base.input, id: "bad id" } },
    { ...base, input: { ...base.input, conversationId: "another-owner" } },
    { ...base, input: { ...base.input, type: "image" } },
  ]
  await serve((_body, req) => req.socket.destroy(), async ({ apiUrl, requests }) => {
    const backend = createChatWorkspaceHttpBackendPort({ apiUrl, timeoutMs: 200 })
    for (const input of invalid) {
      await assert.rejects(backend.send(input), checkFault("invalid_argument"))
    }
    assert.equal(requests.length, 0)
    await assert.rejects(backend.send(base), e =>
      classifyChatWorkspaceHttpFailure(e).kind === "unknown_outcome")
    assert.equal(requests.length, 1)
  })
})
