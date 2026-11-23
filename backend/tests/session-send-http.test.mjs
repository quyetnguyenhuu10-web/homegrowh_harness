import assert from "node:assert/strict"
import { createServer, request as httpRequest } from "node:http"
import { connect } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { test } from "node:test"
import { normalize_error } from "@hh/error-contract"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"

const fields = ["source", "operation", "type", "message", "data", "causes"].sort()
const request = {
  method: "send",
  input: { type: "send", id: "send-1", conversationId: "conversation-1",
    text: "hello", items: { model_id: "chat-model", access: "none" } },
}
const model = {
  provider: "openai", profile: { vendor: "openai", endpoint: "http://127.0.0.1:4433/v1/responses" },
  staticConfig: {
    model: { id: "chat-model", reasoning_effort: "high" },
    protocol: {}, context: {}, tools: {}, conversation: {}, runtime: {},
  },
}
const payload = JSON.stringify({ request, model })
const open = createWorkspaceServerOwner({
  createServer, normalize_error,
  isRequest: input => input !== null && typeof input === "object"
    && typeof input.method === "string" && input.method === "send",
}).openChatWorkspaceServer

function post(url, { method = "POST", body = payload, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const chunked = Object.keys(headers).some(name => name.toLowerCase() === "transfer-encoding")
    const req = httpRequest(url, {
      method,
      headers: { "Content-Type": "application/json",
        ...(body === null || chunked ? {} : { "Content-Length": Buffer.byteLength(body) }),
        ...headers },
    }, res => {
      const buffers = []
      res.on("data", part => buffers.push(Buffer.from(part)))
      res.on("end", () => {
        const text = Buffer.concat(buffers).toString("utf8")
        resolve({ status: res.statusCode, text, json: text ? JSON.parse(text) : undefined })
      })
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(body ?? undefined)
  })
}

async function withServer(sendTrusted, fn, workspaceBridge) {
  const directory = await mkdtemp(join(tmpdir(), "hh-root-session-http-"))
  let server
  try {
    await writeFile(join(directory, "index.html"), "root-ready")
    server = await open(directory, async () => ({ owner: "root" }),
      undefined, undefined, undefined, undefined, undefined,
      workspaceBridge, undefined, sendTrusted)
    await fn(new URL("/v1/session/send", server.url).href)
  } finally {
    await server?.close()
    await rm(directory, { recursive: true, force: true })
  }
}

test("direct private Session admission sends {request,model} without Chat's local IPC route", async () => {
  const calls = [], reverse = []
  await withServer(async (receivedRequest, receivedModel) => {
    calls.push({ request: receivedRequest, model: receivedModel })
    return { accepted: true, sendId: receivedRequest.input.id }
  }, async url => {
    const result = await post(url)
    assert.equal(result.status, 200)
    assert.deepEqual(result.json, { value: { accepted: true, sendId: "send-1" }, error: null })
    assert.deepEqual(calls, [{ request, model }])
    assert.deepEqual(reverse, [])
  }, async packet => { reverse.push(packet); throw Error("Unexpected reverse RPC") })
})

test("trusted Send preserves Root's six-field native error and remains closed until Root Host is ready", async () => {
  const native = {
    source: "session", operation: "start_request", type: "dependency_error",
    message: "native Session rejected the model", data: [{ model: "chat-model" }],
    causes: [{
      source: "provider", operation: "request", type: "http_error",
      message: "provider unavailable", data: [{ status_code: 503 }], causes: [],
    }],
  }
  let ready = false
  await withServer(async () => {
    if (!ready) throw native
    return { accepted: true, sendId: "send-1" }
  }, async url => {
    const unavailable = await post(url)
    assert.equal(unavailable.status, 200)
    assert.deepEqual(unavailable.json, { value: null, error: native })
    ready = true
    assert.deepEqual((await post(url)).json, {
      value: { accepted: true, sendId: "send-1" }, error: null,
    })
  })
})

test("Session endpoint cannot admit when the Root Host capability is missing", async () => {
  await withServer(undefined, async url => {
    const result = await post(url)
    assert.equal(result.status, 503)
    assert.equal(result.json.value, null)
    assert.match(result.json.error.message, /unavailable/)
    assert.deepEqual(Object.keys(result.json.error).sort(), fields)
  })
})

test("Session admission refuses spoofed Host and browser requests before native Send", async () => {
  let calls = 0
  await withServer(async () => { calls++; return { accepted: true, sendId: "send-1" } },
    async url => {
      for (const { headers = {}, method = "POST", status = 403 } of [
        { headers: { Host: "attacker.test" } },
        { headers: { Origin: new URL(url).origin } },
        { headers: { Referer: "http://127.0.0.1/" } },
        { headers: { "Sec-Fetch-Site": "same-origin" } },
        { method: "GET", status: 405 },
      ]) {
        const result = await post(url, { headers, method, body: method === "GET" ? null : payload })
        assert.equal(result.status, status)
        assert.equal(result.json.value, null)
        assert.deepEqual(Object.keys(result.json.error).sort(), fields)
      }
      assert.equal(calls, 0)
      const response = await post(url)
      assert.equal(response.status, 200,
        "Root and Chat use the strict loopback-only trust boundary")
      assert.deepEqual(response.json.value, { accepted: true, sendId: "send-1" })
      assert.equal(calls, 1)
    })
})

test("Session admission refuses malformed envelopes, UTF-8, content type and oversized streams", async () => {
  let calls = 0
  await withServer(async () => { calls++; return true }, async url => {
    for (const [body, status, headers] of [
      ["{invalid", 400],
      [Buffer.from([0xff, 0xfe]), 400],
      ["[]", 400],
      [JSON.stringify({ request, model, injected: true }), 400],
      [JSON.stringify({ request }), 400],
      [JSON.stringify({ request, model, toolExecution: { endpoint: "local", address: "tool.execution" } }), 400],
      [JSON.stringify({ request, model: { ...model,
        staticConfig: { ...model.staticConfig,
          protocol: { registry_path: "D:/chat/configs/model_protocol.json" } } } }), 400],
      [JSON.stringify({ request, model: { ...model,
        staticConfig: { ...model.staticConfig,
          runtime: { runtime_path: "D:/chat/configs/runtimev2.toml" } } } }), 400],
      [JSON.stringify({ request: { method: "bootstrap" }, model }), 400],
      [JSON.stringify({ request, model: null }), 400],
      [payload, 415, { "Content-Type": "text/plain" }],
    ]) {
      const result = await post(url, { body, headers })
      assert.equal(result.status, status)
      assert.equal(result.json.value, null)
      assert.equal(result.json.error.operation, "session_send")
      assert.deepEqual(Object.keys(result.json.error).sort(), fields)
    }
    const tooLarge = await post(url, { body: Buffer.alloc(16 * 1024 * 1024 + 1, 0x20),
      headers: { "Transfer-Encoding": "chunked" } })
    assert.equal(tooLarge.status, 413)
    assert.deepEqual(Object.keys(tooLarge.json.error).sort(), fields)
    assert.equal(calls, 0)
  })
})

test("Session admission succeeds with no owner token header", async () => {
  let calls = 0
  await withServer(async () => { calls++; return true }, async url => {
    assert.equal((await post(url)).status, 200)
    assert.equal(calls, 1)
  })
})

test("Session admission rejects non-loopback peer and listener addresses", async () => {
  let handler, calls = 0
  const fakeServer = {
    listening: true, once() {}, listen(_port, _host, done) { done() },
    address: () => ({ port: 19392 }), closeAllConnections() {},
    close(done) { this.listening = false; done() },
  }
  const fakeOpen = createWorkspaceServerOwner({
    createServer: callback => { handler = callback; return fakeServer },
    normalize_error, isRequest: () => true,
  }).openChatWorkspaceServer
  const server = await fakeOpen(".", async () => null,
    undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, async () => { calls++; return true })
  try {
    for (const socket of [
      { remoteAddress: "192.168.1.20", localAddress: "127.0.0.1" },
      { remoteAddress: "127.0.0.1", localAddress: "192.168.1.10" },
    ]) {
      const req = Object.assign(Readable.from([payload]), {
        url: "/v1/session/send", method: "POST",
        headers: { host: "127.0.0.1:19392", "content-type": "application/json" },
        rawHeaders: [], socket,
      })
      const res = {
        status: 0, body: "",
        writeHead(status) { this.status = status; return this },
        end(body) { this.body = body; return this },
      }
      await handler(req, res)
      assert.equal(res.status, 403)
      assert.equal(JSON.parse(res.body).error.operation, "session_send")
    }
    assert.equal(calls, 0)
  } finally { await server.close() }
})
