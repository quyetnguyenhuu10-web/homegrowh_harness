import assert from "node:assert/strict"
import { createServer } from "node:http"
import { connect } from "node:net"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openSequenceJournal } from "@hh/sequence-journal"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"
import { openBackendEventJournal } from "../src/event_journal.shared_leaf.ts"
// Runtime Public is bundled with the canonical Host dependency graph;
// importing its unbundled TS would bypass the Node24 production resolver.
import { runChatWorkspace } from "../dist/runtime.mjs"

const OWNER = "a".repeat(64)
const WRONG = "b".repeat(64)
const OWNER_HEADER = "X-HH-Gateway-Owner"
const send = { method: "send", input: { type: "send", id: "send-1",
  conversationId: "conv-1", text: "must not dispatch without owner header",
  items: { model_id: "model", access: "none" } } }

async function withServer(token, fn) {
  const root = await mkdtemp(join(tmpdir(), "hh-backend-owner-"))
  const assets = join(root, "assets")
  await mkdir(assets)
  await writeFile(join(assets, "index.html"), "managed-asset")
  const journal = openBackendEventJournal(join(root, "db"), { openSequenceJournal })
  const calls = []
  const mutations = { images: 0, fonts: 0, removedFonts: 0 }
  const { openChatWorkspaceServer } = createWorkspaceServerOwner({
    createServer,
    isRequest: value => value !== null && typeof value === "object"
      && (value.method === "send" || value.method === "bootstrap"),
    normalize_error: cause => ({
      source: "test", operation: "http", type: "dependency_error",
      message: cause instanceof Error ? cause.message : "unrecognized error",
      data: [], causes: [],
    }),
  })
  let owner
  try {
    owner = await openChatWorkspaceServer(assets, async request => {
      calls.push(request)
      return request.method === "send" ? { accepted: true, sendId: request.input.id }
        : { ready: "bootstrap-authorized" }
    }, {
      async upload() { mutations.images++; return { kind: "image", id: "unexpected" } },
      async read() { return { bytes: Buffer.from("image"), mime: "image/png" } },
    }, undefined, {
      async list() { return [] },
      async read() { return { bytes: Buffer.from("font"), mime: "font/woff2" } },
      async upload() { mutations.fonts++; return "unexpected" },
      async remove() { mutations.removedFonts++; return true },
    }, undefined, journal, token)
    const base = owner.url.slice(0, -"index.html".length)
    await fn({ owner, base, calls, mutations, journal })
  } finally {
    await owner?.close()
    journal.close()
    await rm(root, { recursive: true, force: true })
  }
}

async function post(base, body, headers = {}) {
  return fetch(base + "api", { method: "POST", headers: {
    "Content-Type": "application/json", ...headers,
  }, body })
}

async function duplicateOwnerHeader(base, values, body = "{") {
  const url = new URL(base)
  const payload = [
    `POST ${url.pathname}api HTTP/1.1`,
    `Host: ${url.host}`,
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Content-Type: application/json",
    "Connection: close",
    ...values.map(([name, value]) => `${name}: ${value}`),
    "", body,
  ].join("\r\n")
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), "127.0.0.1")
    let received = ""
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("HTTP response timeout")) })
    socket.on("connect", () => socket.write(payload))
    socket.on("data", bytes => { received += bytes.toString("utf8") })
    socket.on("end", () => resolve(received))
    socket.on("error", reject)
  })
}

test("explicitly malformed gateway owner environment rejects before any root/config/Session startup", async () => {
  const original = process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
  const root = process.env.HH_DESKTOP_ROOT
  try {
    delete process.env.HH_DESKTOP_ROOT
    for (const bad of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64),
      "g".repeat(64), " a".repeat(63), "a".repeat(63) + "\n", "é".repeat(64)]) {
      process.env.HH_CHAT_GATEWAY_OWNER_TOKEN = bad
      await assert.rejects(runChatWorkspace(), issue =>
        issue.operation === "bootstrap"
        && issue.message.includes("Invalid HH_CHAT_GATEWAY_OWNER_TOKEN")
        && (bad.length < 16 || !issue.message.includes(bad)))
    }
  } finally {
    if (original === undefined) delete process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
    else process.env.HH_CHAT_GATEWAY_OWNER_TOKEN = original
    if (root === undefined) delete process.env.HH_DESKTOP_ROOT
    else process.env.HH_DESKTOP_ROOT = root
  }
})

test("validated managed owner token is scrubbed from process env before config/Session child spawn", async () => {
  const original = process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
  const root = process.env.HH_DESKTOP_ROOT
  try {
    process.env.HH_CHAT_GATEWAY_OWNER_TOKEN = OWNER
    delete process.env.HH_DESKTOP_ROOT
    await assert.rejects(runChatWorkspace(), issue =>
      issue.operation === "bootstrap" && issue.message === "Missing Chat Workspace root")
    assert.equal(process.env.HH_CHAT_GATEWAY_OWNER_TOKEN, undefined,
      "Validated owner capability must not be inherited by future child processes")
  } finally {
    if (original === undefined) delete process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
    else process.env.HH_CHAT_GATEWAY_OWNER_TOKEN = original
    if (root === undefined) delete process.env.HH_DESKTOP_ROOT
    else process.env.HH_DESKTOP_ROOT = root
  }
})

test("direct server owner argument rejects invalid tokens without starting a listener", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-bad-owner-token-"))
  const { openChatWorkspaceServer } = createWorkspaceServerOwner({
    createServer, isRequest: () => true,
    normalize_error: () => ({ source: "test", operation: "test", type: "test",
      message: "test", data: [], causes: [] }),
  })
  try {
    for (const invalid of ["", "A".repeat(64), "0".repeat(63), "0".repeat(65)]) {
      await assert.rejects(openChatWorkspaceServer(root, async () => true,
        undefined, undefined, undefined, undefined, undefined, invalid),
      /Invalid managed Backend owner token/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("managed POST /api rejects missing/wrong/bad/duplicate owner header BEFORE JSON parse or Send", async () => {
  await withServer(OWNER, async ({ base, calls }) => {
    for (const headers of [{}, { [OWNER_HEADER]: WRONG },
      { [OWNER_HEADER]: OWNER.toUpperCase() }, { [OWNER_HEADER]: "" },
      { [OWNER_HEADER]: OWNER + " extra" },
      { [OWNER_HEADER]: OWNER.slice(0, 63) }]) {
      const response = await post(base, JSON.stringify({ request: send }), headers)
      assert.equal(response.status, 403)
      assert.equal(await response.text(), "")
    }
    const malformedBody = await post(base, "not-valid-json")
    assert.equal(malformedBody.status, 403, "Owner denial happens before JSON parser")
    const duplicated = await duplicateOwnerHeader(base, [
      [OWNER_HEADER, OWNER], [OWNER_HEADER.toLowerCase(), OWNER],
    ])
    assert.match(duplicated, /^HTTP\/1\.1 403 /)
    assert.doesNotMatch(duplicated, new RegExp(OWNER))
    const conflicting = await duplicateOwnerHeader(base, [
      [OWNER_HEADER, WRONG], [OWNER_HEADER.toLowerCase(), OWNER],
    ])
    assert.match(conflicting, /^HTTP\/1\.1 403 /)
    assert.equal(calls.length, 0, "No native DesktopRequest was invoked")
  })
})

test("managed authenticated POST /api permits exact owner header including canonical bootstrap/Send", async () => {
  await withServer(OWNER, async ({ base, calls }) => {
    const boot = await post(base, JSON.stringify({ request: { method: "bootstrap" } }), {
      [OWNER_HEADER]: OWNER,
    })
    assert.equal(boot.status, 200)
    assert.deepEqual(await boot.json(), { value: { ready: "bootstrap-authorized" }, error: null })
    const accepted = await post(base, JSON.stringify({ request: send }), {
      "x-hh-gateway-owner": OWNER,
    })
    assert.equal(accepted.status, 200)
    assert.deepEqual(await accepted.json(), { value: { accepted: true, sendId: "send-1" }, error: null })
    assert.deepEqual(calls, [{ method: "bootstrap" }, send])
  })
})

test("managed mode leaves GET assets and durable read-only backend events available", async () => {
  await withServer(OWNER, async ({ base, owner, journal }) => {
    const index = await fetch(base + "index.html")
    assert.equal(index.status, 200)
    assert.equal(await index.text(), "managed-asset")
    owner.emit({ type: "activity", activity: {
      conversationId: "conv-1", sendId: "send-1", status: "running",
    } })
    const replay = await fetch(base + "events-after?after=0&limit=64")
    assert.equal(replay.status, 200)
    const envelope = await replay.json()
    assert.equal(envelope.headSequence, "1")
    assert.equal(envelope.events.length, 1)
    assert.deepEqual(JSON.parse(envelope.events[0].bodyJson), {
      type: "activity", activity: {
        conversationId: "conv-1", sendId: "send-1", status: "running",
      },
    })
    assert.equal(journal.head(), "1")
    assert.doesNotMatch(JSON.stringify(envelope), new RegExp(OWNER))
    const controller = new AbortController()
    try {
      const live = await fetch(base + "events", { signal: controller.signal })
      assert.equal(live.status, 200)
      assert.match(live.headers.get("content-type"), /text\/event-stream/)
      const frame = await live.body.getReader().read()
      assert.match(Buffer.from(frame.value).toString("utf8"), /chat workspace event stream/)
    } finally { controller.abort() }
  })
})

test("managed image/font POST and font DELETE are refused even with owner header", async () => {
  await withServer(OWNER, async ({ base, mutations }) => {
    for (const [path, method] of [
      ["image-upload/conv-1", "POST"], ["font-upload?name=sample.woff2", "POST"],
      ["font/" + "0".repeat(64), "DELETE"], ["api", "PUT"],
    ]) {
      const response = await fetch(base + path, {
        method, headers: { [OWNER_HEADER]: OWNER },
        ...(method === "POST" ? { body: "payload" } : {}),
      })
      assert.equal(response.status, 403)
    }
    assert.deepEqual(mutations, { images: 0, fonts: 0, removedFonts: 0 })
  })
})

test("legacy mode without owner token continues to accept ordinary POST /api and preserves upload", async () => {
  await withServer(undefined, async ({ base, calls, mutations }) => {
    const boot = await post(base, JSON.stringify({ request: { method: "bootstrap" } }))
    assert.equal(boot.status, 200)
    assert.equal((await boot.json()).value.ready, "bootstrap-authorized")
    const sent = await post(base, JSON.stringify({ request: send }))
    assert.equal(sent.status, 200)
    assert.equal((await sent.json()).value.sendId, "send-1")
    const upload = await fetch(base + "image-upload/conv-1", { method: "POST", body: "test" })
    assert.equal(upload.status, 200)
    assert.equal(mutations.images, 1)
    assert.deepEqual(calls, [{ method: "bootstrap" }, send])
  })
})

test("128 concurrent unauthenticated managed Sends cannot invoke native, subsequent valid bootstrap works", async () => {
  await withServer(OWNER, async ({ base, calls }) => {
    const blocked = await Promise.all(Array.from({ length: 128 }, (_, index) =>
      post(base, JSON.stringify({ request: send }), index % 2
        ? { [OWNER_HEADER]: WRONG } : {})))
    assert.ok(blocked.every(reply => reply.status === 403))
    assert.equal(calls.length, 0)
    const authorized = await post(base, JSON.stringify({ request: { method: "bootstrap" } }), {
      [OWNER_HEADER]: OWNER,
    })
    assert.equal(authorized.status, 200)
    assert.equal(calls.length, 1)
  })
})
