import assert from "node:assert/strict"
import { createServer, request as httpRequest } from "node:http"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openSequenceJournal } from "@hh/sequence-journal"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"
import { openBackendEventJournal } from "../src/event_journal.shared_leaf.ts"

const send = { method: "send", input: { type: "send", id: "send-1",
  conversationId: "conv-1", text: "direct Root endpoint",
  items: { model_id: "model", access: "none" } } }

async function withServer(fn) {
  const root = await mkdtemp(join(tmpdir(), "hh-backend-direct-"))
  const assets = join(root, "assets")
  await mkdir(assets)
  await writeFile(join(assets, "index.html"), "workspace-asset")
  const journal = openBackendEventJournal(join(root, "db"), { openSequenceJournal })
  const calls = []
  const mutations = { images: 0, auxiliary: 0 }
  const { openChatWorkspaceServer } = createWorkspaceServerOwner({
    createServer,
    isRequest: value => value !== null && typeof value === "object"
      && typeof value.method === "string",
    normalize_error: cause => ({ source: "test", operation: "http",
      type: "dependency_error", message: String(cause), data: [], causes: [] }),
  })
  let owner
  try {
    owner = await openChatWorkspaceServer(assets, async request => {
      calls.push(request)
      return request.method === "send"
        ? { accepted: true, sendId: request.input.id }
        : { ready: true }
    }, {
      async upload() { mutations.images++; return { kind: "image", id: "ok" } },
      async read() { return { bytes: Buffer.from("image"), mime: "image/png" } },
    }, undefined, async (req, res, endpoint) => {
      if (endpoint !== "aux" && endpoint !== "aux/modify") return false
      mutations.auxiliary++
      res.writeHead(endpoint === "aux" ? 200 : 204,
        { "Content-Type": "application/json" })
      res.end(endpoint === "aux" ? JSON.stringify({ method: req.method }) : undefined)
      return true
    }, undefined, journal)
    await fn({ owner, base: owner.url.slice(0, -"index.html".length),
      calls, mutations, journal })
  } finally {
    await owner?.close()
    journal.close()
    await rm(root, { recursive: true, force: true })
  }
}

function post(base, request, headers = {}) {
  return fetch(base + "api", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ request }),
  })
}

test("Root uses fixed endpoints without a URL bearer or owner token", async () => {
  await withServer(async ({ owner, base, calls }) => {
    assert.equal(new URL(owner.url).pathname, "/index.html")
    assert.equal(await (await fetch(base + "index.html")).text(), "workspace-asset")
    const bootstrap = await post(base, { method: "bootstrap" })
    assert.equal(bootstrap.status, 200)
    assert.deepEqual((await bootstrap.json()).value, { ready: true })
    const result = await post(base, send)
    assert.equal(result.status, 200)
    assert.deepEqual((await result.json()).value, { accepted: true, sendId: "send-1" })
    assert.deepEqual(calls, [{ method: "bootstrap" }, send])
  })
})

test("direct Root /api still enforces request and Origin policy", async () => {
  await withServer(async ({ base, calls }) => {
    assert.equal((await post(base, send, { Origin: "https://attacker.example" })).status, 403)
    const spoofedHost = await new Promise((resolve, reject) => {
      const wire = httpRequest(base + "api", {
        method: "POST", headers: { Host: "attacker.example",
          "Content-Type": "application/json" },
      }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)) })
      wire.on("error", reject)
      wire.end(JSON.stringify({ request: send }))
    })
    assert.equal(spoofedHost, 404)
    assert.equal((await fetch(base + "api", { method: "DELETE" })).status, 404)
    assert.equal((await post(base, { method: "models_refresh" })).status, 404)
    assert.equal(calls.length, 0)
  })
})

test("direct local Root routes keep durable event replay and auxiliary transport", async () => {
  await withServer(async ({ owner, base, journal, mutations }) => {
    owner.emit({ type: "activity", activity: {
      conversationId: "conv-1", sendId: "send-1", status: "running",
    } })
    const replay = await fetch(base + "events-after?after=0&limit=64")
    assert.equal(replay.status, 200)
    const result = await replay.json()
    assert.equal(result.headSequence, "1")
    assert.equal(result.events.length, 1)
    assert.equal(journal.head(), "1")
    const upload = await fetch(base + "image-upload/conv-1", {
      method: "POST", body: "test",
    })
    assert.equal(upload.status, 200)
    const auxiliary = await fetch(base + "aux/modify", {
      method: "POST", body: "payload",
    })
    assert.equal(auxiliary.status, 204)
    assert.deepEqual(mutations, { images: 1, auxiliary: 1 })
  })
})
