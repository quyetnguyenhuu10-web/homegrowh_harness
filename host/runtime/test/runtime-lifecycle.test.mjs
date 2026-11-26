import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createHostRuntime } from "../dist/runtime.public.js"

const token = "c".repeat(64) // test-only grant
const good = value => ({ value, error: null })
const denied = { source: "fixture", operation: "models_reserve", type: "system_error", message: "reserve refused", data: [{ code: 19 }], causes: [] }
const model = { model_id: "fixture/mock", provider: "openai", name: "Fixture", context_limit: 1024, reasoning_efforts: [], multimodal: [] }
const manifest = JSON.parse(await readFile(new URL("../../../plugins/chat-workspace/plugin.json", import.meta.url), "utf8"))
const config = `version = 1
[[extension]]
id = "fixture-panel"
name = "Panel"
version = "1.0"
description = "Fixture"
icon = "package"
location = "Right Panel"
capability = "panel.right"
view = "right.panel"
logic = "embedded"
script = "embedded.js"
style = "embedded.css"

[[extension]]
id = "fixture-model"
name = "Model"
version = "1.0"
description = "Fixture"
icon = "package"
location = "Model"
capability = "models.register"
view = "service.models"
logic = "embedded"
model_prefixes = ["fixture/"]
requested_apis = ["chat_workspace.models.register", "chat_workspace.models.refresh"]

[[extension]]
id = "uninstalled-model"
name = "Unused"
version = "1.0"
description = "Fixture"
icon = "package"
location = "Model"
capability = "models.register"
view = "service.models"
logic = "embedded"
model_prefixes = ["unused/"]
requested_apis = ["chat_workspace.models.register", "chat_workspace.models.refresh"]
`

async function fixture(t, rejectRegistration = false) {
  const root = await mkdtemp(join(tmpdir(), "hh-runtime-lifecycle-")), profile = join(root, "profile")
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, "configs"), { recursive: true })
  await mkdir(profile, { recursive: true })
  await writeFile(join(root, "configs", "extension.toml"), config)
  await writeFile(join(profile, "extensions-installed.json"), JSON.stringify({ version: 1, installed: ["fixture-panel", "fixture-model"] }))
  async function plugin(id, spec, source) {
    const path = join(root, "plugins", id)
    await mkdir(join(path, "dist"), { recursive: true })
    await writeFile(join(path, "plugin.json"), JSON.stringify(spec))
    await writeFile(join(path, "dist", "plugin.mjs"), source)
  }
  await plugin("chat-workspace", manifest, `export const plugin = { invoke({api}) { if(api === 1) return []; if(api === 2) return ${JSON.stringify({ pluginId: "chat-workspace", runtimeEntry: "dist/backend/workspace_service.mjs", rendererEntry: "dist/desktop/index.html", embeddedScript: "embedded.js", embeddedStyle: "embedded.css" })}; return {uninstalled:true}; } };`)
  const provider = structuredClone(manifest)
  provider.id = "fixture-model"
  provider.capabilities.provides[0] = { capability: "models.register", apis: ["get_error", "extension_models", "uninstall"] }
  provider.apis[1].name = "extension_models"
  provider.apis[1].output = { type: "object", required: ["value", "error"], properties: { value: { type: "array" }, error: { type: "null" } }, additionalProperties: false }
  await plugin("fixture-model", provider, `export const plugin = { invoke({api}) { if(api === 1) return []; if(api === 2) return ${JSON.stringify(good([model]))}; return {uninstalled:true}; } };`)
  const calls = [], server = createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    calls.push({ url: req.url, input, authorization: req.headers.authorization })
    const result = rejectRegistration && input.request?.method === "models_reserve" ? { value: null, error: denied } : good(true)
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const runtime = await createHostRuntime({ root, profile, argument: key => key === "--chat-model-url" ? `http://127.0.0.1:${server.address().port}/v1/models` : undefined, extensionHostToken: token, nodeExecutable: process.execPath })
  t.after(() => runtime.close())
  const agent = async input => {
    const url = calls[0].input.url
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(input) })
    return res.json()
  }
  return { root, runtime, calls, agent, server }
}

test("real shared runtime attaches once, reserves all namespaces, restores installed models, and detaches without backend shutdown", async t => {
  const { root, runtime, calls, agent, server } = await fixture(t)
  const [a, b] = await Promise.all([runtime.start(), runtime.start()])
  assert.equal(a, b)
  assert.deepEqual(calls.map(c => c.url), ["/v1/extension/host", "/v1/models", "/v1/models"])
  assert.equal(calls[0].authorization, `Bearer ${token}`)
  assert.equal(calls[1].authorization, undefined)
  assert.deepEqual(calls[1].input.request, { method: "models_reserve", namespaces: [{ extensionId: "fixture-model", prefixes: ["fixture/"] }, { extensionId: "uninstalled-model", prefixes: ["unused/"] }] })
  assert.deepEqual(calls[2].input.request, { method: "models_register", extensionId: "fixture-model", prefixes: ["fixture/"], models: [model] })
  assert.equal((await agent({ method: "list" })).error, null)
  const opened = await agent({ method: "open", extensionId: "fixture-panel", conversationId: "fixture-conversation" })
  assert.equal(opened.value, null)
  assert.equal(opened.error.operation, "extension_open")
  assert.notEqual((await runtime.chatRequest({ method: "shutdown" })).error, null)
  assert.equal(calls.length, 3)
  const workerFiles = await readdir(join(root, "plugins", "fixture-model", "dist"))
  assert.ok(workerFiles.some(name => name.includes(".hh-agent-")), "embedded resident exists before shutdown")
  await Promise.all([runtime.close(), runtime.close()])
  assert.deepEqual(calls.at(-1), { url: "/v1/extension/host", input: { url: null }, authorization: `Bearer ${token}` })
  assert.equal(calls.length, 4)
  assert.deepEqual(await readdir(join(root, "plugins", "fixture-model", "dist")), ["plugin.mjs"])
  assert.equal(server.listening, true)
  assert.notEqual((await runtime.chatRequest({ method: "bootstrap" })).error, null)
  await assert.rejects(runtime.start())
  await assert.rejects(agent({ method: "list" }))
})

test("startup model restore failure preserves backend cause and detaches the partially registered host", async t => {
  const { runtime, calls, agent, server } = await fixture(t, true)
  await assert.rejects(runtime.start(), cause => { assert.deepEqual(cause, denied); return true })
  assert.deepEqual(calls.map(c => c.url), ["/v1/extension/host", "/v1/models", "/v1/extension/host"])
  assert.deepEqual(calls.at(-1).input, { url: null })
  await assert.rejects(agent({ method: "list" }))
  await runtime.close()
  assert.equal(calls.length, 3, "close must not detach twice after startup cleanup")
  assert.equal(server.listening, true)
})
