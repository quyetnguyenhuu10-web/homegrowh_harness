import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { fork } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  SendIdLedgerFault, openSendIdLedger,
} from "../dist/ledger.public.js"

const SOURCE_EPOCH = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const otherEpoch = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const sourceHash = text =>
  "sha256:" + createHash("sha256").update(text, "utf8").digest("hex")
const principal = {
  backendId: "backend-main", userId: "alice", clientId: "desktop",
  conversationId: "conversation-1", requestId: "outer-request-1",
  sendId: "send-1",
}
function claim(changes = {}) {
  const metadata = { ...principal, ...changes }
  const sendInput = {
    type: "send", id: metadata.sendId,
    conversationId: metadata.conversationId,
    text: "Xin chào 👋! Here is my original text.",
    items: { model_id: "gpt-6", access: "standard" },
  }
  return { ...metadata, sendInput: { ...sendInput, ...changes.sendInput } }
}
function proof(changes = {}) {
  return {
    backendId: "backend-main", sendId: "send-1", conversationId: "conversation-1",
    sourceEpoch: SOURCE_EPOCH, sourceSequence: "1",
    bodyHash: sourceHash("genuine backend HostEvent:1"),
    kind: "activity", status: "running", ...changes,
  }
}
async function withLedger(run) {
  const directory = mkdtempSync(join(tmpdir(), "hh-send-id-"))
  const file = join(directory, "ledger.sqlite")
  let ledger = openSendIdLedger(file)
  try {
    await run({
      ledger, file,
      reopen() {
        ledger.close()
        ledger = openSendIdLedger(file)
        return ledger
      },
    })
  } finally {
    ledger.close()
    rmSync(directory, { force: true, recursive: true, maxRetries: 8, retryDelay: 50 })
  }
}
function isFault(type) {
  return error => error instanceof SendIdLedgerFault && error.type === type
}
function worker(file, overrides = {}) {
  const entry = new URL("./process-worker.mjs", import.meta.url)
  const data = { ...principal, ...overrides }
  const child = fork(entry, [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      HH_TEST_DB_FILE: file,
      HH_TEST_BACKEND: data.backendId,
      HH_TEST_USER: data.userId,
      HH_TEST_CLIENT: data.clientId,
      HH_TEST_CONVERSATION: data.conversationId,
      HH_TEST_REQUEST: data.requestId,
      HH_TEST_SEND_ID: data.sendId,
      HH_TEST_TEXT: overrides.text ?? "A durable Send claim",
      HH_TEST_CRASH: overrides.crash ? "1" : "0",
    },
  })
  const ready = new Promise((done, reject) => {
    child.on("error", reject)
    child.on("exit", code => { if (!readySeen) reject(Error("Child exited before ready: " + code)) })
    let readySeen = false
    child.on("message", message => {
      if (message?.status !== "ready") return
      readySeen = true
      done()
    })
  })
  const outcome = new Promise((done, reject) => {
    child.once("error", reject)
    child.on("message", message => {
      if (message?.status !== "ready") done(message)
    })
  })
  const exit = new Promise((done, reject) => {
    child.once("error", reject)
    child.once("exit", code => done(code))
  })
  return { child, ready, outcome, exit, run() { child.send("go") } }
}

test("two open SQLite connections serialize claims; same request/payload is idempotent", async () => {
  await withLedger(async ({ ledger: first, file, reopen }) => {
    const second = openSendIdLedger(file)
    try {
      const input = claim()
      const created = first.claim(input)
      assert.equal(created.status, "claimed")
      assert.match(created.fingerprint, /^sha256:[0-9a-f]{64}$/)
      const found = second.claim(input)
      assert.deepEqual(found, { ...created, status: "existing" })
      assert.deepEqual(second.lookup({ backendId: principal.backendId, sendId: principal.sendId }),
        Object.fromEntries(Object.entries(created).filter(([key]) => key !== "status")))
      const differentOrder = { ...input, sendInput: {
        items: { access: "standard", model_id: "gpt-6" },
        text: input.sendInput.text, conversationId: input.sendInput.conversationId,
        id: input.sendInput.id, type: "send",
      } }
      assert.equal(second.claim(differentOrder).status, "existing")
      assert.equal(first.claim(differentOrder).fingerprint, created.fingerprint)
      second.close()
      const third = reopen()
      assert.equal(third.claim(input).status, "existing")
      assert.deepEqual(third.lookup({ backendId: principal.backendId, sendId: principal.sendId }),
        Object.fromEntries(Object.entries(created).filter(([key]) => key !== "status")))
    } finally { second.close() }
  })
})

test("backend-global Send ID cannot move across request, user, client or conversation", async () => {
  await withLedger(async ({ ledger }) => {
    ledger.claim(claim())
    for (const variant of [
      { requestId: "outer-request-2" },
      { userId: "bob" },
      { clientId: "phone" },
      { conversationId: "conversation-2" },
      { backendId: "backend-main", clientId: "remote" },
    ]) {
      const candidate = claim(variant)
      assert.throws(() => ledger.claim(candidate), isFault("duplicate_identity"))
    }
    assert.throws(() => ledger.claim(claim({ sendInput: { text: "Different text" } })),
      isFault("body_mismatch"))
    assert.throws(() => ledger.claim(claim({ sendInput: {
      items: { model_id: "gpt-6", access: "high" },
    } })), isFault("body_mismatch"))
    assert.throws(() => ledger.claim(claim({ sendId: "send-2" })),
      isFault("duplicate_identity"),
      "Reusing outer requestId for a different Send ID on the same route is unsafe")
    const otherBackend = ledger.claim(claim({
      backendId: "backend-other", requestId: "outer-request-2",
    }))
    assert.equal(otherBackend.status, "claimed",
      "Canonical Backend Send map is scoped to a backend process")
  })
})

test("strict text-only Send rejects default substitution, invalid UTF-16 and unsupported fields", async () => {
  await withLedger(async ({ ledger }) => {
    const valid = claim()
    const malformed = [
      { ...valid, sendInput: { ...valid.sendInput, images: [] } },
      { ...valid, sendInput: { ...valid.sendInput, mcpMentions: [] } },
      { ...valid, sendInput: { ...valid.sendInput, text: "" } },
      { ...valid, sendInput: { ...valid.sendInput, text: "\0" } },
      { ...valid, sendInput: { ...valid.sendInput, text: " ".repeat(10) } },
      { ...valid, sendInput: { ...valid.sendInput, text: "a".repeat(32769) } },
      { ...valid, sendInput: { ...valid.sendInput, text: "test\ud800" } },
      { ...valid, sendInput: { ...valid.sendInput, text: "\udc00test" } },
      { ...valid, sendInput: { ...valid.sendInput, items: { model_id: "", access: "standard" } } },
      { ...valid, sendInput: { ...valid.sendInput, items: { model_id: "  gpt-6", access: "standard" } } },
      { ...valid, sendInput: { ...valid.sendInput, items: { model_id: "gpt-6", access: "a\nb" } } },
      { ...valid, sendInput: { ...valid.sendInput, items: { model_id: "gpt-6", access: "standard", extra: "x" } } },
      { ...valid, sendInput: { ...valid.sendInput, items: { model_id: "gpt-6" } } },
      { ...valid, sendInput: { ...valid.sendInput, id: "different" } },
      { ...valid, sendInput: { ...valid.sendInput, conversationId: "foreign" } },
      { ...valid, sendInput: { ...valid.sendInput, type: "other" } },
      { ...valid, sendId: "send with space" },
      { ...valid, requestId: "" },
      { ...valid, extra: "no" },
      { ...valid, sendInput: null },
    ]
    for (const [index, input] of malformed.entries()) {
      assert.throws(() => ledger.claim(input),
        error => error instanceof SendIdLedgerFault,
        "Unsafe Send input accepted at #" + index + ": " + JSON.stringify(input).slice(0, 100))
    }
    assert.equal(ledger.lookup({ backendId: "backend-main", sendId: "send-1" }), null)
    assert.throws(() => ledger.lookup({ backendId: "backend-main", sendId: "send-1", userId: "bob" }),
      isFault("invalid_argument"))
    assert.throws(() => ledger.lookup({ backendId: "backend-main", sendId: "01 send" }),
      isFault("invalid_send_input"))
  })
})

test("canonical Send fingerprint preserves Unicode exact values without mutating caller", async () => {
  await withLedger(async ({ ledger }) => {
    const combined = "Café🙂\nmodel=『gpt-6』"
    const decomposed = "Cafe\u0301🙂\nmodel=『gpt-6』"
    const first = claim({ sendInput: { text: combined } })
    const originalJson = JSON.stringify(first)
    const stored = ledger.claim(first)
    assert.equal(JSON.stringify(first), originalJson,
      "Canonical fingerprint must never rewrite the original caller input")
    assert.equal(stored.fingerprint, sourceHash(JSON.stringify({
      type: "send", id: "send-1", conversationId: "conversation-1",
      text: combined, items: { model_id: "gpt-6", access: "standard" },
    })))
    assert.throws(() => ledger.claim(claim({ sendInput: { text: decomposed } })),
      isFault("body_mismatch"),
      "NFC vs NFD are different exact Send values, not a normalization opportunity")
  })
})

test("evidence only stores trusted positive source sequence/hash; never infers finalization", async () => {
  await withLedger(async ({ ledger, reopen }) => {
    assert.throws(() => ledger.recordEvidence(proof()), isFault("missing_claim"))
    ledger.claim(claim())
    const first = ledger.recordEvidence(proof())
    assert.equal(first.statusOfRecord, "recorded")
    assert.equal(first.sourceId, SOURCE_EPOCH + ".1")
    assert.equal(ledger.recordEvidence(proof()).statusOfRecord, "existing")
    assert.throws(() => ledger.recordEvidence(proof({ bodyHash: sourceHash("tampered") })),
      isFault("evidence_conflict"))
    assert.throws(() => ledger.recordEvidence(proof({ conversationId: "foreign" })),
      isFault("scope_mismatch"))
    assert.throws(() => ledger.recordEvidence(proof({ sourceSequence: "0" })),
      isFault("invalid_argument"))
    assert.throws(() => ledger.recordEvidence(proof({ sourceSequence: "01" })),
      isFault("invalid_argument"))
    assert.throws(() => ledger.recordEvidence(proof({ sourceEpoch: otherEpoch, sourceSequence: "2" })),
      isFault("epoch_mismatch"))
    const done = ledger.recordEvidence(proof({
      sourceSequence: "9", bodyHash: sourceHash("real completed event"), status: "completed",
    }))
    assert.equal(done.statusOfRecord, "recorded")
    const persisted = ledger.recordEvidence({
      backendId: principal.backendId,
      sendId: principal.sendId,
      conversationId: principal.conversationId,
      sourceEpoch: SOURCE_EPOCH, sourceSequence: "12",
      bodyHash: sourceHash("real send_persisted"),
      kind: "send_persisted", throughPosition: "24",
    })
    assert.equal(persisted.kind, "send_persisted")
    assert.equal(persisted.throughPosition, "24")
    assert.throws(() => ledger.recordEvidence(proof({
      sourceSequence: "10", bodyHash: sourceHash("out-of-order running"),
    })), isFault("cursor_regression"))
    assert.throws(() => ledger.recordEvidence(proof({
      sourceSequence: "13", bodyHash: sourceHash("forged changed terminal"),
      status: "failed",
    })), isFault("evidence_conflict"))
    assert.throws(() => ledger.recordEvidence(proof({
      sourceSequence: "13", bodyHash: sourceHash("forged reverted running"),
      status: "running",
    })), isFault("evidence_conflict"))
    const events = ledger.lookupEvidence({
      backendId: "backend-main", sendId: "send-1",
    })
    assert.deepEqual(events.map(record => record.sourceSequence), ["1", "9", "12"])
    assert.deepEqual(events.map(record => record.kind),
      ["activity", "activity", "send_persisted"])
    assert.equal(events[1].status, "completed")
    const reopened = reopen()
    assert.deepEqual(reopened.lookupEvidence({
      backendId: "backend-main", sendId: "send-1",
    }), events)
    assert.equal(reopened.recordEvidence(proof({
      sourceSequence: "9", bodyHash: sourceHash("real completed event"), status: "completed",
    })).statusOfRecord, "existing")
  })
})

test("positive evidence cannot be reused across Send IDs on the same backend stream", async () => {
  await withLedger(async ({ ledger }) => {
    ledger.claim(claim())
    ledger.claim(claim({
      sendId: "send-2", requestId: "outer-request-2",
    }))
    ledger.recordEvidence(proof())
    assert.throws(() => ledger.recordEvidence(proof({
      sendId: "send-2",
    })), isFault("evidence_conflict"))
    assert.throws(() => ledger.recordEvidence(proof({
      sendId: "send-2", sourceSequence: "2",
      kind: "send_persisted", status: "running",
    })), isFault("invalid_argument"))
    assert.throws(() => ledger.recordEvidence({
      backendId: "backend-main", sendId: "send-2",
      conversationId: "conversation-1", sourceEpoch: SOURCE_EPOCH,
      sourceSequence: "2", bodyHash: sourceHash("persisted"),
      kind: "send_persisted", throughPosition: "0",
    }), isFault("invalid_argument"))
    const other = ledger.recordEvidence({
      backendId: "backend-main", sendId: "send-2",
      conversationId: "conversation-1", sourceEpoch: SOURCE_EPOCH,
      sourceSequence: "2", bodyHash: sourceHash("persisted"),
      kind: "send_persisted", throughPosition: "1",
    })
    assert.equal(other.statusOfRecord, "recorded")
  })
})

test("three independent Node processes race: precisely one irreversible claimant", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-send-process-race-"))
  const file = join(directory, "claims.sqlite")
  const children = [
    worker(file, { requestId: "request-A", clientId: "desktop" }),
    worker(file, { requestId: "request-B", clientId: "mobile" }),
    worker(file, { requestId: "request-C", userId: "bob" }),
  ]
  try {
    await Promise.all(children.map(child => child.ready))
    for (const child of children) child.run()
    const outcomes = await Promise.all(children.map(child => child.outcome))
    await Promise.all(children.map(child => child.exit))
    assert.equal(outcomes.filter(item => item.status === "claimed").length, 1)
    assert.equal(outcomes.filter(item => item.status === "rejected").length, 2)
    assert.ok(outcomes.filter(item => item.status === "rejected")
      .every(item => item.type === "duplicate_identity"), JSON.stringify(outcomes))
    const ledger = openSendIdLedger(file)
    try {
      const owner = ledger.lookup({ backendId: "backend-main", sendId: "send-1" })
      assert.ok(owner)
      assert.ok(["request-A", "request-B", "request-C"].includes(owner.requestId))
      assert.equal(ledger.lookupEvidence({
        backendId: "backend-main", sendId: "send-1",
      }).length, 0, "Claim is not evidence of native execution")
    } finally { ledger.close() }
  } finally {
    for (const child of children) child.child.kill()
    rmSync(directory, { force: true, recursive: true, maxRetries: 8, retryDelay: 50 })
  }
})

test("crash after durable claim but before scheduler admission leaves blocked orphan", {
  timeout: 15_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-send-orphan-"))
  const file = join(directory, "ledger.sqlite")
  const child = worker(file, {
    crash: true, requestId: "orphan-request", clientId: "desktop",
  })
  try {
    await child.ready
    child.run()
    const outcome = await child.outcome
    assert.equal(outcome.status, "claimed")
    assert.equal(outcome.crashedAfterClaim, true)
    assert.equal(await child.exit, 17)
    let ledger = openSendIdLedger(file)
    const lookup = ledger.lookup({ backendId: "backend-main", sendId: "send-1" })
    assert.equal(lookup.requestId, "orphan-request")
    assert.deepEqual(ledger.lookupEvidence({ backendId: "backend-main", sendId: "send-1" }), [])
    assert.throws(() => ledger.claim(claim({ requestId: "new-request" })),
      isFault("duplicate_identity"),
      "An orphan reservation can NEVER be rolled back because the send may have been applied")
    ledger.close()
    ledger = openSendIdLedger(file)
    try {
      assert.equal(ledger.lookup({ backendId: "backend-main", sendId: "send-1" }).requestId,
        "orphan-request")
    } finally { ledger.close() }
  } finally {
    child.child.kill()
    rmSync(directory, { force: true, recursive: true, maxRetries: 8, retryDelay: 50 })
  }
})

test("invalid or closed ledger never silently falls back to RAM or resets reservations", async () => {
  assert.throws(() => openSendIdLedger(":memory:"), isFault("invalid_argument"))
  assert.throws(() => openSendIdLedger("./relative.sqlite"), isFault("invalid_argument"))
  await withLedger(async ({ ledger, file }) => {
    const first = ledger.claim(claim())
    ledger.close()
    ledger.close()
    assert.throws(() => ledger.claim(claim()), isFault("closed"))
    assert.throws(() => ledger.lookup({ backendId: "backend-main", sendId: "send-1" }),
      isFault("closed"))
    const recovered = openSendIdLedger(file)
    try {
      assert.equal(recovered.claim(claim()).fingerprint, first.fingerprint)
      assert.equal(recovered.claim(claim()).status, "existing")
    } finally { recovered.close() }
  })
})
