import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { openHostControl } from "../dist/control.public.js"
import { createRemoteHostRuntime } from "../dist/client.public.js"

const token = "a".repeat(64), webToken = "d".repeat(64)
const good = value => ({ value, error: null })
const entry = { url: "http://127.0.0.1:12345/chat/index.html", entry: { pluginId: "chat-workspace", embeddedScript: "embedded.js", embeddedStyle: "embedded.css" } }
async function fixture(t) {
  const calls = []
  const runtime = {
    async start() { calls.push(["start"]); return entry },
    async chatRequest(request) { calls.push(["chat", request]); return good(request) },
    async extensionCommand(request) { calls.push(["extension", request]); return good(request.action === "create" ? { conversationId: "fixture-conversation" } : true) },
    setLifecycle(...args) { calls.push(["lifecycle", ...args]) },
    async resetPanels() { calls.push(["reset"]) },
  }
  const control = await openHostControl(runtime, token, webToken)
  t.after(() => control.close())
  const post = async (input, { grant = token, extra = {}, path = "/v1/host/request" } = {}) => {
    const response = await fetch(new URL(path, control.url), { method: "POST", headers: { Authorization: `Bearer ${grant}`, "Content-Type": "application/json", ...extra }, body: JSON.stringify(input) })
    return { status: response.status, packet: await response.json() }
  }
  return { control, calls, post }
}

test("private control authenticates each finite request, without frontend presence", async t => {
  const { control, calls, post } = await fixture(t)
  const request = { method: "chat_request", request: { method: "bootstrap" } }
  assert.equal((await post(request, { grant: "b".repeat(64) })).status, 403)
  for (const name of ["Origin", "Referer", "Sec-Fetch-Site"]) assert.equal((await post(request, { extra: { [name]: "https://example.invalid" } })).status, 403)
  assert.deepEqual(calls, [["start"]])
  assert.deepEqual((await post({ method: "entry" })).packet, good(entry))
  assert.deepEqual((await post(request)).packet, good(request.request))
  assert.deepEqual((await post({ method: "extension_command", request: { method: "list" } })).packet, good(true))
  assert.deepEqual((await post({ method: "set_lifecycle", extensionId: "x", switchLifecycle: "retain" })).packet, good(true))
  const before = structuredClone(calls)
  const removed = await fetch(new URL("/v1/host/renderer", control.url), { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(removed.status, 404); await removed.json()
  assert.equal((await post({ requestId: "old" }, { path: "/v1/host/renderer-ack" })).status, 404)
  assert.deepEqual(calls, before)
  assert.deepEqual((await post({ method: "reset_panels" })).packet, good(true))
  assert.equal(calls.filter(c => c[0] === "reset").length, 1)
})

test("scoped Web grant permits only vendor creation", async t => {
  const { control, calls, post } = await fixture(t)
  const before = structuredClone(calls)
  const options = { grant: webToken }
  for (const input of [{ method: "entry" }, { method: "chat_request", request: { method: "models_refresh" } }, { method: "extension_command", request: { method: "list" } }, { method: "set_lifecycle" }, { method: "reset_panels" }]) {
    const response = await post(input, options); assert.equal(response.status, 403); assert.equal(response.packet.value, null)
  }
  const removed = await fetch(new URL("/v1/host/renderer", control.url), { headers: { Authorization: `Bearer ${webToken}` } })
  assert.equal(removed.status, 403); await removed.json()
  assert.deepEqual(calls, before)
  const request = { method: "web_vendor_create", extensionId: "antigravity", repositoryPath: "D:/fixture" }
  assert.deepEqual(await post(request, options), { status: 200, packet: good(true) })
  assert.deepEqual(calls.slice(before.length), [["extension", { method: "vendor_conversation", action: "create", extensionId: "antigravity", repositoryPath: "D:/fixture" }], ["extension", { method: "vendor_conversation", action: "authorize", extensionId: "antigravity", conversationId: "fixture-conversation" }]])
})

test("independent clients have no attach state, idle requests, or implicit reset", async t => {
  const { control, calls } = await fixture(t)
  const a = createRemoteHostRuntime(control.url, token), b = createRemoteHostRuntime(control.url, token)
  await Promise.all([a.start(), b.start()])
  assert.deepEqual(await a.extensionCommand({ method: "list" }), good(true))
  const before = structuredClone(calls)
  await a.close()
  assert.deepEqual(calls, before)
  assert.deepEqual(await b.chatRequest({ method: "bootstrap" }), good({ method: "bootstrap" }))
  await b.resetPanels()
  await b.close()
  assert.equal(calls.filter(c => c[0] === "reset").length, 1)
})

test("ambiguous HTTP failure affects only its request; no replay or permanent disconnect", async t => {
  let calls = 0
  const server = createServer(async (req, res) => {
    for await (const chunk of req) { void chunk }
    if (++calls === 1) res.socket.destroy()
    else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(good(true)))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const client = createRemoteHostRuntime(`http://127.0.0.1:${server.address().port}/v1/host/request`, token)
  assert.notEqual((await client.extensionCommand({ method: "install", extensionId: "fixture" })).error, null)
  assert.equal(calls, 1)
  assert.deepEqual(await client.extensionCommand({ method: "list" }), good(true))
  assert.equal(calls, 2)
  await client.close()
})
