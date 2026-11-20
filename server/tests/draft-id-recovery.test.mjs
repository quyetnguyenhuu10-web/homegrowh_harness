import assert from "node:assert/strict"
import { createServer } from "node:http"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openDraftIdLedger } from "@hh/draft-id-ledger"
import { openServerApp } from "../dist/app.public.js"
import { startPrivateGatewayHttp } from "../dist/private_http.public.js"

const desktop = { userId: "owner", clientId: "desktop" }
const phone = { userId: "owner", clientId: "phone" }
const queue = (draftId = "draft-1", text = "First draft", conversationId = "conv-one") => ({
  method: "queue_draft", conversationId,
  input: { id: draftId, conversationId, text },
})
const confirm = (draftId = "draft-1", conversationId = "conv-one") => ({
  method: "confirm_draft", conversationId, draftId,
})
function forbidden(app, principal, requestId, command) {
  assert.throws(() => app.submit(principal, { requestId, command }),
    issue => issue?.type === "duplicate_identity"
      || issue?.type === "body_mismatch"
      || issue?.type === "draft_id_unresolved",
    "Second identity for one durable Draft ID must fail before the Gateway outbox")
}
async function fixture(run) {
  const directory = mkdtempSync(join(tmpdir(), "hh-draft-id-claim-"))
  const path = "/" + "b".repeat(48) + "/api"
  const seen = []
  const backend = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== path) {
      response.writeHead(404).end(); return
    }
    let raw = ""
    for await (const chunk of request) raw += chunk.toString("utf8")
    const command = JSON.parse(raw).request
    seen.push(command)
    const value = command.method === "queue_draft"
      ? { type: "intervention", id: command.input.id,
        conversationId: command.input.conversationId, text: command.input.text,
        status: "queued" }
      : command.method === "confirm_draft"
        ? { accepted: true, draftId: command.draftId,
          confirmRequestId: command.requestId }
      : { removed: true }
    response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ value, error: null }))
  })
  await new Promise((done, reject) => {
    backend.once("error", reject)
    backend.listen(0, "127.0.0.1", done)
  })
  const config = {
    dbFile: join(directory, "gateway.sqlite"), streamEpoch: "draft-claim-v0",
    backends: [{ backendId: "backend-a",
      apiUrl: "http://127.0.0.1:" + backend.address().port + path }],
    users: [{ userId: "owner", clientIds: ["desktop", "phone"],
      conversations: [
        { conversationId: "conv-one", backendId: "backend-a" },
        { conversationId: "conv-two", backendId: "backend-a" },
      ] }],
  }
  try { await run({ config, seen, directory }) }
  finally {
    backend.closeAllConnections()
    await new Promise(done => backend.close(done))
    rmSync(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}
async function twoHops(app) {
  assert.equal((await app.dispatchOne("app_to_gateway")).claim.priority, "P1")
  assert.equal((await app.dispatchOne("gateway_to_backend")).claim.priority, "P1")
  assert.equal(await app.dispatchOne(), null)
}

test("two devices and two outer request IDs cannot requeue a native Draft ID after backend restart", async () => {
  await fixture(async ({ config, seen }) => {
    let app = openServerApp(config)
    try {
      assert.equal(app.submit(desktop, {
        requestId: "outer-desktop", command: queue(),
      }).status, "queued")
      forbidden(app, phone, "outer-phone", queue())
      forbidden(app, desktop, "outer-different", queue())
      forbidden(app, desktop, "outer-tampered", queue("draft-1", "tampered"))
      assert.equal(app.stats().queued, 1)
      await twoHops(app)
      assert.equal(seen.length, 1)
    } finally { app.close() }
    // Reopening the app stands in for backend restart (native RAM is empty).
    app = openServerApp(config)
    try {
      forbidden(app, phone, "new-device-after-restart", queue())
      forbidden(app, desktop, "new-id-after-restart", queue())
      assert.equal(app.submit(desktop, {
        requestId: "outer-desktop", command: queue(),
      }).status, "existing")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(seen.length, 1)
    } finally { app.close() }
  })
})

test("existing Slice 9 P1 queue outbox backfills immutable Draft-ID claim on upgrade", async () => {
  await fixture(async ({ config, seen }) => {
    let app = openServerApp(config)
    try {
      app.submit(desktop, { requestId: "historical-queue", command: queue("old-draft") })
      await twoHops(app)
    } finally { app.close() }
    const ledgerPath = config.dbFile + ".draft-ids.sqlite"
    assert.ok(existsSync(ledgerPath))
    rmSync(ledgerPath)
    app = openServerApp(config)
    try {
      forbidden(app, phone, "new-device", queue("old-draft"))
      assert.equal(app.submit(desktop, {
        requestId: "historical-queue", command: queue("old-draft"),
      }).status, "existing")
      app.submit(phone, { requestId: "unrelated-queue",
        command: queue("another-draft", "Independent", "conv-two") })
      await twoHops(app)
      assert.equal(seen.length, 2)
      assert.ok(existsSync(ledgerPath))
    } finally { app.close() }
  })
})

test("orphan durable Draft claim never permits resubmitting even with identical outer ID", async () => {
  await fixture(async ({ config, seen }) => {
    const db = openDraftIdLedger(config.dbFile + ".draft-ids.sqlite")
    try {
      assert.equal(db.claim({ backendId: "backend-a", userId: desktop.userId,
        clientId: desktop.clientId, conversationId: "conv-one",
        requestId: "claimed-but-crashed", draftId: "stranded",
        draftInput: queue("stranded").input }).status, "claimed")
    } finally { db.close() }
    const app = openServerApp(config)
    try {
      assert.throws(() => app.submit(desktop, {
        requestId: "claimed-but-crashed", command: queue("stranded"),
      }), issue => issue?.type === "draft_id_unresolved")
      forbidden(app, phone, "other-client", queue("stranded"))
      assert.equal(app.stats().queued, 0)
      assert.equal(await app.dispatchOne(), null)
      assert.equal(seen.length, 0)
    } finally { app.close() }
  })
})

test("private Draft inclusion evidence is owner-scoped, positive-only and never exposes Draft text", async () => {
  await fixture(async ({ config, seen }) => {
    const queries = []
    let proof = { state: "unknown" }
    const app = openServerApp({ ...config,
      draftEvidence: query => { queries.push(query); return proof },
    })
    const primaryToken = "draft-owner-" + "x".repeat(48)
    const secondaryToken = "draft-phone-" + "y".repeat(48)
    const listener = await startPrivateGatewayHttp({
      port: 0,
      authenticate: token => token === primaryToken ? desktop
        : token === secondaryToken ? phone : null,
      submit: (principal, request) => app.submit(principal, request),
      draftEvidence: (principal, query) => app.readDraftEvidence(principal, query),
    })
    const evidenceUrl = new URL("/v1/drafts/evidence", listener.url)
    evidenceUrl.searchParams.set("conversationId", "conv-one")
    evidenceUrl.searchParams.set("draftId", "proof-draft")
    const get = (url = evidenceUrl, token = primaryToken) => fetch(url, {
      headers: { Authorization: "Bearer " + token },
    })
    try {
      assert.equal((await get()).status, 404,
        "An arbitrary native event must not be readable without an admitted Draft ID")
      app.submit(desktop, { requestId: "proof-owner", command: queue("proof-draft") })
      await twoHops(app)
      const before = await get()
      assert.equal(before.status, 200)
      assert.deepEqual((await before.json()).evidence, { state: "unknown" })
      assert.deepEqual(queries, [{
        backendId: "backend-a", conversationId: "conv-one", draftId: "proof-draft",
      }])
      proof = { state: "confirmed", confirmed: {
        sourceEpoch: "01234567-89ab-4def-8abc-000000000000",
        sourceId: "01234567-89ab-4def-8abc-000000000000.1",
        sourceSequence: "1", messageId: "01234567-89ab-4def-8abc-000000000001",
        bodyHash: "sha256:" + "a".repeat(64),
        // Even if a trusted callback accidentally includes private text,
        // only explicit metadata is allowed across the HTTP boundary.
        text: "private prompt must not be exposed",
      } }
      const confirmed = await get()
      assert.equal(confirmed.status, 200)
      const response = await confirmed.json()
      assert.equal(response.evidence.state, "confirmed")
      assert.equal(response.evidence.confirmed.bodyHash, "sha256:" + "a".repeat(64))
      assert.equal(JSON.stringify(response).includes("private prompt"), false)
      assert.equal((await get(evidenceUrl, secondaryToken)).status, 200,
        "A separately authenticated device of the same user can inspect proof")
      assert.equal((await get(evidenceUrl, "not-authenticated")).status, 401)
      const unknownDraft = new URL(evidenceUrl)
      unknownDraft.searchParams.set("draftId", "not-claimed")
      assert.equal((await get(unknownDraft)).status, 404)
      const invalidQuery = new URL(evidenceUrl)
      invalidQuery.searchParams.append("draftId", "duplicate")
      assert.equal((await get(invalidQuery)).status, 400)
      const unknownConversation = new URL(evidenceUrl)
      unknownConversation.searchParams.set("conversationId", "foreign-conversation")
      assert.equal((await get(unknownConversation)).status, 502,
        "Unknown conversation fails closed without claiming native proof")
      assert.equal(seen.length, 1, "Read-only proof never queues or confirms a native request")
    } finally {
      await listener.close()
      app.close()
    }
  })
})

test("native confirm requires applied queue receipt; two devices cannot confirm the same Draft twice", async () => {
  await fixture(async ({ config, seen }) => {
    let expectedBackendRequestId = ""
    const queries = []
    let sourceProof = { state: "unknown" }
    let app = openServerApp({ ...config,
      confirmEvidence: query => { queries.push(query); return sourceProof },
    })
    try {
      assert.throws(() => app.submit(phone, {
        requestId: "before-any-queue", command: confirm(),
      }), error => error.type === "draft_not_owned")
      assert.equal(app.submit(desktop, {
        requestId: "queue-first", command: queue(),
      }).priority, "P1")
      assert.throws(() => app.submit(phone, {
        requestId: "before-native-queue", command: confirm(),
      }), error => error.type === "queue_not_confirmed")
      assert.equal(seen.length, 0)
      await twoHops(app)
      assert.equal(seen.length, 1)
      assert.equal(app.submit(phone, {
        requestId: "phone-confirm", command: confirm(),
      }).priority, "P1")
      assert.throws(() => app.submit(desktop, {
        requestId: "duplicate-desktop", command: confirm(),
      }), error => error.type === "duplicate_identity")
      assert.throws(() => app.submit(phone, {
        requestId: "other-phone-confirm", command: confirm(),
      }), error => error.type === "duplicate_identity")
      await twoHops(app)
      assert.equal(seen.length, 2)
      assert.deepEqual(seen.map(value => value.method),
        ["queue_draft", "confirm_draft"])
      const receipt = app.readReceipt(phone, {
        requestId: "phone-confirm", conversationId: "conv-one", method: "confirm_draft",
      })
      assert.equal(receipt.backendIncoming.state, "applied")
      expectedBackendRequestId = receipt.backendRequestId
      assert.equal(seen[1].requestId, expectedBackendRequestId)
      assert.notEqual(seen[1].requestId, "phone-confirm",
        "Native correlation must use immutable Gateway-to-Backend message ID")
      assert.deepEqual(JSON.parse(receipt.backendIncoming.resultJson), {
        status: "accepted", accepted: true, draftId: "draft-1",
        confirmRequestId: expectedBackendRequestId,
      })
      assert.equal(app.readDraftEvidence(desktop, {
        conversationId: "conv-one", draftId: "draft-1",
      }).confirmation.state, "unknown",
      "HTTP accepted does not provide Native Request inclusion")
      assert.deepEqual(queries.at(-1), {
        backendId: "backend-a", conversationId: "conv-one",
        draftId: "draft-1", confirmRequestId: expectedBackendRequestId,
      })
      sourceProof = { state: "confirmed", confirmed: {
        sourceEpoch: "12345678-9abc-4def-8abc-000000000000",
        sourceId: "12345678-9abc-4def-8abc-000000000000.8",
        sourceSequence: "8", messageId: "12345678-9abc-4def-8abc-000000000001",
        bodyHash: "sha256:" + "a".repeat(64),
        sendId: "native-send-one", nativeTurnId: "20",
        text: "MUST NOT LEAK PRIVATE DRAFT TEXT",
      } }
      const positive = app.readDraftEvidence(desktop, {
        conversationId: "conv-one", draftId: "draft-1",
      })
      assert.equal(positive.confirmation.state, "confirmed")
      assert.equal(positive.confirmation.confirmed.sendId, "native-send-one")
      assert.equal(JSON.stringify(positive).includes("PRIVATE DRAFT"), false)
    } finally { app.close() }
    app = openServerApp(config)
    try {
      assert.equal(app.submit(phone, {
        requestId: "phone-confirm", command: confirm(),
      }).status, "existing")
      assert.throws(() => app.submit(desktop, {
        requestId: "after-restart", command: confirm(),
      }), error => error.type === "duplicate_identity")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(seen.length, 2)
    } finally { app.close() }
  })
})

test("confirmation fence orphan between ledger commit and Gateway admission cannot enqueue Native", async () => {
  await fixture(async ({ config, seen }) => {
    const app = openServerApp(config)
    try {
      app.submit(desktop, { requestId: "queued-first", command: queue("orphan") })
      await twoHops(app)
      const ledger = openDraftIdLedger(config.dbFile + ".draft-ids.sqlite")
      try {
        assert.equal(ledger.claimConfirmation({
          backendId: "backend-a", userId: "owner", clientId: "phone",
          conversationId: "conv-one", draftId: "orphan",
          requestId: "crashed-before-confirm-outbox",
        }).status, "claimed")
      } finally { ledger.close() }
      assert.throws(() => app.submit(phone, {
        requestId: "crashed-before-confirm-outbox", command: confirm("orphan"),
      }), error => error.type === "confirm_id_unresolved")
      assert.throws(() => app.submit(desktop, {
        requestId: "new-outer-confirm", command: confirm("orphan"),
      }), error => error.type === "duplicate_identity")
      assert.equal(seen.length, 1)
      assert.equal(await app.dispatchOne(), null)
    } finally { app.close() }
  })
})

test("startup backfills P1 native confirmations across devices from an older immutable outbox", async () => {
  await fixture(async ({ config, seen }) => {
    let app = openServerApp(config)
    try {
      app.submit(desktop, { requestId: "old-queue", command: queue("old-confirm") })
      await twoHops(app)
      app.submit(phone, { requestId: "old-confirm-outer", command: confirm("old-confirm") })
      await twoHops(app)
    } finally { app.close() }
    const ledger = config.dbFile + ".draft-ids.sqlite"
    assert.ok(existsSync(ledger))
    rmSync(ledger)
    app = openServerApp(config)
    try {
      assert.equal(app.submit(phone, { requestId: "old-confirm-outer",
        command: confirm("old-confirm") }).status, "existing")
      assert.throws(() => app.submit(desktop, {
        requestId: "new-confirm-after-upgrade", command: confirm("old-confirm"),
      }), error => error.type === "duplicate_identity")
      assert.equal(await app.dispatchOne(), null)
      assert.equal(seen.length, 2)
      assert.ok(existsSync(ledger))
    } finally { app.close() }
  })
})

test("private HTTP requires authorization and native queue applied before P1 confirmation admission", async () => {
  await fixture(async ({ config, seen }) => {
    const app = openServerApp(config)
    const tokenDesktop = "draft-confirm-desktop-" + "x".repeat(48)
    const tokenPhone = "draft-confirm-phone-" + "y".repeat(48)
    const http = await startPrivateGatewayHttp({
      port: 0,
      authenticate: token => token === tokenDesktop ? desktop
        : token === tokenPhone ? phone : null,
      submit: (principal, request) => app.submit(principal, request),
      receipt: (principal, id) => app.readReceipt(principal, id),
      draftEvidence: (principal, input) => app.readDraftEvidence(principal, input),
    })
    async function post(requestId, command, token = tokenDesktop) {
      return fetch(new URL("/v1/commands", http.url), {
        method: "POST",
        headers: { Authorization: "Bearer " + token,
          "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, command }),
      })
    }
    try {
      assert.equal((await post("unknown", confirm("http-draft"))).status === 202, false)
      assert.equal((await post("unauth-confirm", confirm("http-draft"), "forged")).status, 401)
      for (const malicious of [
        { ...confirm("http-draft"), confirmRequestId: "attacker" },
        { ...confirm("http-draft"), priorityLane: "stop" },
        { ...confirm("http-draft"), userId: "other" },
        { ...confirm("http-draft"), draftId: "\udc00" },
      ]) {
        const response = await post("untrusted-" + Object.keys(malicious).length
          + "-" + String(malicious.draftId), malicious)
        assert.equal(response.status, 400)
      }
      assert.equal((await post("queue-http", queue("http-draft"))).status, 202)
      const premature = await post("premature-phone", confirm("http-draft"), tokenPhone)
      assert.notEqual(premature.status, 202,
        "Queue HTTP admission without backend-applied native receipt must not permit confirm")
      await twoHops(app)
      const confirmed = await post("phone-native-confirm", confirm("http-draft"), tokenPhone)
      assert.equal(confirmed.status, 202)
      assert.equal((await confirmed.json()).priority, "P1")
      assert.notEqual((await post("duplicate-desktop", confirm("http-draft"))).status, 202)
      await twoHops(app)
      assert.equal(seen.length, 2)
      assert.equal(seen[1].method, "confirm_draft")
      const phoneReceipt = await fetch(new URL("/v1/receipts/phone-native-confirm", http.url), {
        headers: { Authorization: "Bearer " + tokenPhone },
      })
      assert.equal(phoneReceipt.status, 200)
      assert.equal((await phoneReceipt.json()).backendIncoming.state, "applied")
      assert.equal((await fetch(new URL("/v1/receipts/phone-native-confirm", http.url), {
        headers: { Authorization: "Bearer " + tokenDesktop },
      })).status, 404)
      const evidenceUrl = new URL("/v1/drafts/evidence", http.url)
      evidenceUrl.searchParams.set("conversationId", "conv-one")
      evidenceUrl.searchParams.set("draftId", "http-draft")
      const status = await fetch(evidenceUrl, {
        headers: { Authorization: "Bearer " + tokenDesktop },
      })
      assert.equal(status.status, 200)
      assert.deepEqual((await status.json()).confirmation, { state: "unknown" },
        "HTTP accepted is never Native inclusion proof")
    } finally {
      await http.close()
      app.close()
    }
  })
})
