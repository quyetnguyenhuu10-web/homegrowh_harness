import assert from "node:assert/strict"
import { createServer, request as httpRequest } from "node:http"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { test } from "node:test"
import { normalize_error } from "@hh/error-contract"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"

const sixFields = ["source", "operation", "type", "message", "data", "causes"]
const open = createWorkspaceServerOwner({
  createServer, normalize_error, isRequest: () => false,
}).openChatWorkspaceServer

function send(url, { method = "POST", body = '{"type":"poll"}', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? undefined : body
    const chunked = Object.keys(headers).some(name => name.toLowerCase() === "transfer-encoding")
    const req = httpRequest(url, {
      method, headers: {
        "Content-Type": "application/json",
        ...(payload === undefined || chunked ? {} : { "Content-Length": Buffer.byteLength(payload) }),
        ...headers,
      },
    }, res => {
      const chunks = []
      res.on("data", chunk => chunks.push(Buffer.from(chunk)))
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        let json
        try { json = JSON.parse(text) } catch { /* static assets are not JSON */ }
        resolve({ status: res.statusCode, body: text, json })
      })
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(payload)
  })
}

async function withServer(handler, fn) {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-http-"))
  const assets = join(directory, "assets")
  await mkdir(assets)
  await writeFile(join(assets, "index.html"), "desktop-still-works")
  let owner
  try {
    owner = await open(assets, async () => ({ desktop: true }),
      undefined, undefined, undefined, undefined, undefined, handler)
    const publicUrl = new URL("/v1/workspace", owner.url).href
    await fn({ owner, publicUrl })
  } finally {
    await owner?.close()
    await rm(directory, { recursive: true, force: true })
  }
}

test("loopback Workspace POST uses no bearer or owner header; preserves Result and Root errors", async () => {
  const observed = []
  const rootError = {
    source: "root", operation: "reverse", type: "dependency_error",
    message: "original root failure", data: [{ code: 32 }],
    causes: [{ source: "native", operation: "open", type: "system_error",
      message: "sharing violation", data: [{ win32: 32 }], causes: [] }],
  }
  await withServer(async input => {
    observed.push(input)
    if (input.fail) throw rootError
    return { received: input }
  }, async ({ owner, publicUrl }) => {
    for (const input of [
      { type: "poll" },
      { type: "reply", id: "r1", value: { ok: true }, error: null },
      { type: "reverse", op: "session.invoke", args: { name: "test" } },
      { type: "event", name: "session_end", payload: { id: "c" } },
    ]) {
      const result = await send(publicUrl, { body: JSON.stringify(input) })
      assert.equal(result.status, 200)
      assert.deepEqual(result.json, { value: { received: input }, error: null })
    }
    assert.equal(observed.length, 4)
    const failed = await send(publicUrl, { body: '{"type":"reverse","fail":true}' })
    assert.equal(failed.status, 200)
    assert.equal(failed.json.value, null)
    assert.deepEqual(Object.keys(failed.json.error).sort(), sixFields.slice().sort())
    assert.deepEqual(failed.json.error, rootError)
    const asset = await send(owner.url, { method: "GET", body: null })
    assert.equal(asset.status, 200)
    assert.equal(asset.body, "desktop-still-works")
  })
})

test("direct Workspace HTTP accepts calls without owner credentials", async () => {
  let calls = 0
  await withServer(async input => { calls++; return input.type }, async ({ publicUrl }) => {
    const missing = await send(publicUrl)
    assert.equal(missing.status, 200)
    assert.deepEqual(missing.json, { value: "poll", error: null })
    assert.equal(calls, 1)
  })
})

test("Workspace route refuses browser, malformed JSON and unsupported methods before bridge", async () => {
  const observed = []
  await withServer(async input => { observed.push(input); return true }, async ({ publicUrl }) => {
    const invalid = [
      [{ method: "GET", body: null }, 405],
      [{ headers: { Origin: new URL(publicUrl).origin } }, 403],
      [{ headers: { Referer: "https://example.test/" } }, 403],
      [{ headers: { "Sec-Fetch-Site": "same-origin" } }, 403],
      [{ headers: { "Sec-Fetch-Mode": "cors" } }, 403],
      [{ headers: { Host: "attacker.test" } }, 403],
      [{ headers: { "Content-Type": "text/plain" } }, 415],
      [{ body: "bad-json" }, 400],
      [{ body: Buffer.from([0xff, 0xfe]) }, 400],
      [{ body: "[]" }, 400],
      [{ body: '{"type":"unknown"}' }, 400],
      [{ body: '{"type":["poll"]}' }, 400],
    ]
    for (const [options, status] of invalid) {
      const result = await send(publicUrl, options)
      assert.equal(result.status, status, JSON.stringify(options.headers ?? options.body))
      assert.equal(result.json.value, null)
      assert.deepEqual(Object.keys(result.json.error).sort(), sixFields.slice().sort())
      assert.ok(Array.isArray(result.json.error.causes))
    }
    assert.deepEqual(observed, [])
  })
})

test("Workspace HTTP enforces 16 MiB for chunked JSON before calling the bridge", async () => {
  let calls = 0
  await withServer(async () => { calls++; return true }, async ({ publicUrl }) => {
    const prefix = '{"type":"poll","padding":"', suffix = '"}'
    const allowed = prefix + "a".repeat(16 * 1024 * 1024 - prefix.length - suffix.length) + suffix
    assert.equal(Buffer.byteLength(allowed), 16 * 1024 * 1024)
    assert.equal((await send(publicUrl, { body: allowed })).status, 200)
    const response = await send(publicUrl, {
      body: Buffer.alloc(16 * 1024 * 1024 + 1, 0x20),
      headers: { "Transfer-Encoding": "chunked" },
    })
    assert.equal(response.status, 413)
    assert.equal(response.json.value, null)
    assert.equal(response.json.error.type, "protocol_error")
    assert.deepEqual(Object.keys(response.json.error).sort(), sixFields.slice().sort())
    assert.equal(calls, 1)
  })
})

test("Workspace route rejects a non-loopback socket even with a loopback Host", async () => {
  let listener
  const fakeServer = {
    listening: true,
    once() {},
    listen(_port, _host, done) { done() },
    address: () => ({ port: 19392 }),
    closeAllConnections() {},
    close(done) { fakeServer.listening = false; done() },
  }
  const openFake = createWorkspaceServerOwner({
    createServer: handler => { listener = handler; return fakeServer },
    normalize_error, isRequest: () => false,
  }).openChatWorkspaceServer
  let calls = 0
  const owner = await openFake(".", async () => null,
    undefined, undefined, undefined, undefined, undefined,
    async () => { calls++; return true })
  try {
    for (const socket of [
      { remoteAddress: "192.168.1.20", localAddress: "127.0.0.1" },
      { remoteAddress: "127.0.0.1", localAddress: "192.168.1.10" },
    ]) {
      const req = Object.assign(Readable.from(['{"type":"poll"}']), {
        url: "/v1/workspace", method: "POST",
        headers: { host: "127.0.0.1:19392", "content-type": "application/json" },
        socket,
      })
      const response = {
        status: 0, text: "",
        writeHead(status) { this.status = status; return this },
        end(value) { this.text = value; return this },
      }
      await listener(req, response)
      assert.equal(response.status, 403)
      assert.equal(JSON.parse(response.text).error.type, "protocol_error")
    }
    assert.equal(calls, 0)
  } finally {
    await owner.close()
  }
})
