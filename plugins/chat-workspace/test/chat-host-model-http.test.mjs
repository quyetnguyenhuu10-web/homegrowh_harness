import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import { createRequire } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

// Use the exact production protocol source via the same esbuild alias. Node
// cannot type-strip a workspace-linked .ts package under node_modules.
const root = fileURLToPath(new URL("../../..", import.meta.url))
const { build } = createRequire(resolve(root, "host/desktop/package.json"))("esbuild")
const directory = await mkdtemp(join(tmpdir(), "hh-chat-model-http-"))
const entry = resolve(directory, "chat-model.mjs")
await build({
  entryPoints: [resolve(root, "plugins/chat-workspace/scripts/chat-host-model-http.mjs")],
  outfile: entry, bundle: true, platform: "node", format: "esm", target: "node24",
  alias: {
    "@hh/error-contract": resolve(root, "package/error_contract/error.mjs"),
    "@hh/desktop-protocol": resolve(root, "package/desktop_protocol/src/protocol.public.ts"),
  },
})
after(async () => rm(directory, { recursive: true, force: true }))
const { openChatHostModelHttp } = await import(pathToFileURL(entry).href)

test("Chat loopback listener requires no token and rejects browser-origin control requests", async () => {
  const calls = []
  const server = await openChatHostModelHttp({ dispatch: async request => {
    calls.push(request)
    return { models: [], revision: 0 }
  } })
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:[0-9]+\/v1\/models$/)
    const send = async (request, headers = {}, path = server.url) => {
      const res = await fetch(path, {
        method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ request }), signal: AbortSignal.timeout(3000),
      })
      return { status: res.status, body: await res.json() }
    }
    const denied = await send({ method: "models_refresh" }, { Origin: "https://untrusted.test" })
    assert.equal(denied.status, 403)
    assert.equal(denied.body.error.operation, "host_authorize")
    assert.equal(calls.length, 0)
    const invalid = await send({ method: "send", input: {} })
    assert.equal(invalid.status, 400)
    assert.equal(calls.length, 0)
    const unrelated = await send({ method: "models_refresh" }, {},
      server.url.replace("/v1/models", "/v1/workspace"))
    assert.equal(unrelated.status, 404)
    const valid = await send({ method: "models_refresh" })
    assert.equal(valid.status, 200)
    assert.equal(valid.body.error, null)
    assert.deepEqual(valid.body.value, { models: [], revision: 0 })
    assert.deepEqual(calls, [{ method: "models_refresh" }])
    const malformed = await new Promise((resolve, reject) => {
      const url = new URL(server.url)
      const req = httpRequest(url, { method: "POST",
        headers: ["Host", url.host, "Content-Type", "application/json",
          "Origin", "https://untrusted.test", "Origin", "https://untrusted.test"] }, response => {
        let payload = ""
        response.on("data", chunk => { payload += chunk })
        response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(payload) }))
      })
      req.once("error", reject)
      req.end(JSON.stringify({ request: { method: "models_refresh" } }))
    })
    assert.equal(malformed.status, 403)
    assert.equal(calls.length, 1)
  } finally { await server.close() }
})

test("Chat loopback listener starts without opt-in env and validates port", async () => {
  const server = await openChatHostModelHttp({ dispatch() { return true } })
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/models$/)
  await server.close()
  await assert.rejects(openChatHostModelHttp({ port: -1, dispatch() {} }),
    { operation: "host_models" })
})

test("Chat-owned Desktop request is accepted directly and cannot be sent to Root model API", async () => {
  const observed = []
  const server = await openChatHostModelHttp({
    rootUrl: "http://127.0.0.1:3456/v1/workspace",
    dispatch: () => { throw Error("Model API must not handle this request") },
    dispatchWorkspace: request => {
      observed.push(request)
      return request.method === "list_directory"
        ? [{ name: "src", path: join(directory, "src"), type: "directory" }]
        : { access: "none" }
    },
  })
  try {
    const target = server.url.replace("/v1/models", "/v1/chat/requests")
    const request = { method: "get_access", conversationId: "c1" }
    const post = (path, headers = {}) => fetch(path, { method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ request }), signal: AbortSignal.timeout(3000) })
    assert.equal((await post(target, { "Sec-Fetch-Site": "same-origin" })).status, 403)
    const accepted = await post(target)
    assert.equal(accepted.status, 200)
    assert.deepEqual(await accepted.json(), { value: { access: "none" }, error: null })
    assert.deepEqual(observed, [request])
    assert.equal((await post(server.url)).status, 400)
    assert.deepEqual(observed, [request])
    const explorer = { method: "list_directory", conversationId: "c1", path: directory }
    // File Explorer uses the same authenticated command endpoint with
    // a separately validated request body.
    const list = await fetch(target, { method: "POST", headers: {
      "Content-Type": "application/json",
    }, body: JSON.stringify({ request: explorer }) })
    assert.equal(list.status, 200)
    assert.deepEqual((await list.json()).value,
      [{ name: "src", path: join(directory, "src"), type: "directory" }])
    assert.deepEqual(observed.at(-1), explorer)
    const invalid = await fetch(target, { method: "POST", headers: {
      "Content-Type": "application/json",
    }, body: JSON.stringify({ request: { ...explorer, path: "" } }) })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error.operation, "chat_request")
    assert.deepEqual(observed.at(-1), explorer, "Malformed request must not reach Chat filesystem owner")
  } finally { await server.close() }
})
