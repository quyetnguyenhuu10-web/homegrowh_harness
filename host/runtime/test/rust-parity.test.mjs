// Actual Rust Host process vs the preserved TypeScript owner, with identical
// local fixture data and independent profiles. No real backend or provider.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { createHostRuntime } from "../dist/runtime.public.js"
import { openHostControl } from "../dist/control.public.js"
import { createRemoteHostRuntime } from "../dist/client.public.js"

const repo = fileURLToPath(new URL("../../../", import.meta.url))
const executable = resolve(repo, "host/runtime/target/debug", process.platform === "win32" ? "hh-host-runtime.exe" : "hh-host-runtime")
const workerScript = resolve(repo, "host/runtime/runtime/execution_worker.mjs")
const grants = { extension: "a".repeat(64), desktop: "b".repeat(64), web: "c".repeat(64) }
const good = value => ({ value, error: null })
const fault = (operation, message, data = []) => ({ source: "desktop", operation, type: "protocol_error", message, data, causes: [] })
const denied = { source: "fixture", operation: "mock_workspace", type: "dependency_error", message: "fixture refused", data: [{ code: 19 }], causes: [{ source: "fixture", operation: "inner", type: "system_error", message: "original cause", data: [{ exact: true }], causes: [] }] }
const bad = error => ({ value: null, error })
const model = { model_id: "fixture/mock", provider: "openai", name: "Fixture", context_limit: 1024, reasoning_efforts: [], multimodal: [] }
const workspaceManifest = JSON.parse(await readFile(resolve(repo, "plugins/chat-workspace/plugin.json"), "utf8"))
const descriptor = { pluginId: "chat-workspace", runtimeEntry: "dist/backend/workspace_service.mjs", rendererEntry: "dist/desktop/index.html", embeddedScript: "embedded.js", embeddedStyle: "embedded.css" }
const repositoryPath = process.platform === "win32" ? "D:/fixture/repository" : "/fixture/repository"
const modelAPIs = '["chat_workspace.models.register", "chat_workspace.models.refresh", "chat_workspace.conversations"]'
const config = `version = 1
[[extension]]
id = "codex-gateway"
name = "Fixture Vendor"
version = "1.0"
description = "Fixture vendor"
icon = "package"
location = "Right Panel"
capability = "models.register"
view = "right.panel"
logic = "embedded"
script = "embedded.js"
style = "embedded.css"
model_prefixes = ["fixture/"]
requested_apis = ${modelAPIs}

[[extension]]
id = "fixture-panel"
name = "Fixture Panel"
version = "1.0"
description = "Fixture panel"
icon = "asset:fixture.svg"
location = "Right Panel"
capability = "panel.right"
view = "right.panel"
logic = "embedded"
script = "embedded.js"
style = "embedded.css"
switch_lifecycle = "retain"

[[extension]]
id = "uninstalled-model"
name = "Unused Model"
version = "1.0"
description = "Fixture uninstalled provider"
icon = "package"
location = "Model"
capability = "models.register"
view = "service.models"
logic = "embedded"
model_prefixes = ["unused/"]
requested_apis = ["chat_workspace.models.register", "chat_workspace.models.refresh"]
`

const deadline = async (promise, label, ms = 15000) => {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`${label} deadline`)), ms) })]) }
  finally { clearTimeout(timer) }
}
function checkError(error) {
  assert.deepEqual(Object.keys(error).sort(), ["causes", "data", "message", "operation", "source", "type"])
  for (const key of ["source", "operation", "type", "message"]) assert.equal(typeof error[key], "string")
  assert.ok(Array.isArray(error.data)); assert.ok(Array.isArray(error.causes))
  error.causes.forEach(checkError)
}
const requireError = packet => { assert.equal(packet.value, null); checkError(packet.error); return packet.error }
function fakeManifest(id, capability, models) {
  const manifest = structuredClone(workspaceManifest)
  manifest.id = id
  manifest.capabilities.provides[0] = { capability, apis: ["get_error", "describe", "uninstall", ...(models ? ["extension_models"] : [])] }
  manifest.apis[1].output = { type: "object", required: ["pluginId"], properties: { pluginId: { const: id } }, additionalProperties: false }
  if (models) manifest.apis.push({ id: 4, name: "extension_models", input: { type: "object", additionalProperties: false, required: [], properties: {} }, output: { type: "object", required: ["value", "error"], properties: { value: { type: "array" }, error: { type: "null" } }, additionalProperties: false } })
  return manifest
}

async function fixture({ failReserve = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "hh-rust-parity-")), profile = join(root, "profile")
  const runtimeConfig = join(root, "configs", "runtimev2.toml")
  const calls = []
  let agentUrl
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const part of req) chunks.push(part)
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      const request = input.request
      if (req.url === "/v1/extension/host" && typeof input.url === "string") agentUrl = input.url
      calls.push({ url: req.url, authorization: req.headers.authorization ?? null, input: req.url === "/v1/extension/host" && typeof input.url === "string" ? { ...input, url: "<agent-url>" } : input })
      let result = good(true)
      if (req.url === "/v1/extension/host") {
        if (req.headers.authorization !== `Bearer ${grants.extension}`) throw Error("wrong extension grant")
      } else if (req.headers.authorization !== undefined) throw Error("unexpected Workspace grant")
      else if (failReserve && request?.method === "models_reserve") result = bad(denied)
      else if (request?.method === "vendor_conversation" && request.action === "create") result = good({ conversationId: "fixture-conversation" })
      else if (request?.method === "get_access") result = bad(denied)
      else if (request?.method === "bootstrap") result = good({ fixture: true })
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result))
    } catch (error) { res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify(bad(fault("fixture", String(error))))) }
  })
  try {
    await mkdir(join(root, "configs"), { recursive: true }); await mkdir(profile)
    await writeFile(join(root, "configs", "extension.toml"), config)
    await writeFile(runtimeConfig, "# test-only runtime configuration\n")
    await writeFile(join(profile, "extensions-installed.json"), JSON.stringify({ version: 1, installed: ["codex-gateway"] }))
    async function plugin(id, manifest, outputs) {
      const dir = join(root, "plugins", id)
      await mkdir(join(dir, "dist"), { recursive: true })
      await writeFile(join(dir, "plugin.json"), JSON.stringify(manifest))
      // Explicitly fail if a Host grant leaks into a Rust execution worker.
      // The baseline runs with no grants in process.env; grants are parameters.
      await writeFile(join(dir, "dist", "plugin.mjs"), `export const plugin = { invoke({api}) { if (["HH_HOST_RUNTIME_TOKEN", "HH_HOST_RUNTIME_WEB_TOKEN", "HH_CHAT_EXTENSION_HOST_TOKEN", "HH_PLUGIN_EXECUTION_GRANT"].some(key => process.env[key])) throw Error("Host grant leaked to plugin"); return ${JSON.stringify(outputs)}[api]; } };`)
      await writeFile(join(dir, "dist", "embedded.js"), "// test asset\n")
      await writeFile(join(dir, "dist", "embedded.css"), "/* test asset */\n")
    }
    await plugin("chat-workspace", workspaceManifest, { 1: [], 2: descriptor, 3: { uninstalled: true } })
    await plugin("codex-gateway", fakeManifest("codex-gateway", "models.register", true), { 1: [], 2: { pluginId: "codex-gateway" }, 3: { uninstalled: true, message: "fixture vendor removed" }, 4: good([model]) })
    await plugin("fixture-panel", fakeManifest("fixture-panel", "panel.right", false), { 1: [], 2: { pluginId: "fixture-panel" }, 3: { uninstalled: true, message: "fixture panel removed" } })
    await writeFile(join(root, "plugins", "fixture-panel", "fixture.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok) })
  } catch (cause) { server.close(); await rm(root, { recursive: true, force: true }); throw cause }
  const origin = `http://127.0.0.1:${server.address().port}`
  return { root, profile, runtimeConfig, calls, server, origin, chatUrl: `${origin}/v1/models`, agentUrl: () => agentUrl,
    async dispose() { await new Promise(ok => { server.close(ok); server.closeAllConnections() }); await rm(root, { recursive: true, force: true }) } }
}

async function startTS(f) {
  const runtime = await createHostRuntime({ root: f.root, profile: f.profile, argument: key => key === "--chat-model-url" ? f.chatUrl : undefined, extensionHostToken: grants.extension, nodeExecutable: process.execPath })
  try {
    const control = await openHostControl(runtime, grants.desktop, grants.web)
    return { url: control.url, close: async () => { try { await control.close() } finally { await runtime.close() } } }
  } catch (cause) { await runtime.close(); throw cause }
}

// Keep only OS/process discovery environment, never real provider credentials.
function childEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|home|appdata|localappdata|programfiles(?:\(x86\))?|programdata|systemdrive|homedrive|homepath)$/i.test(key)))
  return { ...env, HH_CHAT_EXTENSION_HOST_TOKEN: grants.extension, HH_HOST_RUNTIME_TOKEN: grants.desktop, HH_HOST_RUNTIME_WEB_TOKEN: grants.web }
}
function launchRust(f) {
  const child = spawn(executable, ["--root", f.root, "--node", process.execPath, "--worker-script", workerScript, "--chat-model-url", f.chatUrl, "--runtime-config", f.runtimeConfig, "--profile", f.profile], { cwd: repo, env: childEnvironment(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  const readyRecords = [], stdout = createInterface({ input: child.stdout })
  let stderr = "", spawnError
  child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-65536) })
  child.stdin.on("error", () => {})
  child.once("error", error => { spawnError = error })
  const exited = new Promise(done => child.once("close", (code, signal) => done({ code, signal, spawnError, stderr, readyRecords })))
  const announced = new Promise(done => stdout.on("line", line => {
    let packet
    try { packet = JSON.parse(line) } catch { return }
    if (packet.type === "host_runtime_ready") { readyRecords.push(packet); done(packet) }
  }))
  async function stop() {
    child.stdin.end()
    try { return await deadline(exited, "Rust supervisor EOF shutdown", 20000) }
    catch (cause) { child.kill(); await deadline(exited, "Rust forced shutdown", 5000); throw cause }
  }
  return { child, exited, stop, ready: async () => {
    const packet = await deadline(Promise.race([announced, exited.then(exit => { throw Error(`Rust exited before ready: ${JSON.stringify(exit)}`) })]), "Rust ready", 25000)
    assert.match(packet.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/host\/request$/)
    return packet.url
  } }
}
async function post(url, grant, input) {
  const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${grant}`, "Content-Type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(10000) })
  return { status: response.status, packet: await response.json() }
}

async function trace(implementation) {
  const f = await fixture()
  let runtime, processOwner, client
  try {
    if (implementation === "ts") runtime = await startTS(f)
    else {
      processOwner = launchRust(f)
      runtime = { url: await processOwner.ready(), close: async () => { const exit = await processOwner.stop(); assert.equal(exit.code, 0, exit.stderr); assert.equal(exit.readyRecords.length, 1) } }
    }
    assert.match(f.agentUrl(), /^http:\/\/127\.0\.0\.1:\d+\/extension-control$/)
    const agent = (input, grant = grants.extension) => post(f.agentUrl(), grant, input)
    const host = (input, grant = grants.desktop) => post(runtime.url, grant, input)
    const ext = request => host({ method: "extension_command", request })
    const results = {}
    const capture = async (name, request, expectedStatus = 200) => {
      const response = await request
      assert.equal(response.status, expectedStatus, `${implementation}: ${name}`)
      if (response.packet.error !== null) requireError(response.packet)
      results[name] = response
      return response.packet
    }
    const startup = structuredClone(f.calls)
    assert.deepEqual(startup.map(c => c.url), ["/v1/extension/host", "/v1/models", "/v1/models"])
    assert.deepEqual(startup[1].input.request, { method: "models_reserve", namespaces: [{ extensionId: "codex-gateway", prefixes: ["fixture/"] }, { extensionId: "uninstalled-model", prefixes: ["unused/"] }] })
    assert.deepEqual(startup[2].input.request, { method: "models_register", extensionId: "codex-gateway", prefixes: ["fixture/"], models: [model] })
    const entry = await capture("entry", host({ method: "entry" }))
    assert.deepEqual(entry, good({ url: `${f.origin}/chat/index.html`, entry: { pluginId: "chat-workspace", url: `${f.origin}/chat/index.html`, embeddedScript: "embedded.js", embeddedStyle: "embedded.css" } }))
    results.entry = { status: 200, packet: good({ ...entry.value, url: "<workspace-url>", entry: { ...entry.value.entry, url: "<workspace-url>" } }) }
    const list = await capture("catalog", agent({ method: "list" }))
    assert.deepEqual(list.value.map(({ id, installed }) => [id, installed]), [["codex-gateway", true], ["fixture-panel", false], ["uninstalled-model", false]])
    assert.equal(list.value[1].iconUrl, `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64")}`)
    assert.equal(requireError(await capture("headlessOpen", agent({ method: "open", extensionId: "codex-gateway", conversationId: "fixture-conversation" }))).operation, "extension_open")
    assert.equal(requireError(await capture("uninstalledOpen", agent({ method: "open", extensionId: "fixture-panel" }))).operation, "extension_open")
    requireError(await capture("agentWrongGrant", agent({ method: "list" }, grants.desktop), 401))
    requireError(await capture("agentInvalidIdentity", agent({ method: "open", extensionId: "../outside" }), 400))
    requireError(await capture("agentMissingPackage", agent({ method: "deploy", extensionId: "missing-fixture", install: false })))
    assert.deepEqual(await capture("directExtension", ext({ method: "list" })), list)
    requireError(await capture("webChatDenied", host({ method: "chat_request", request: { method: "bootstrap" } }, grants.web), 403))
    requireError(await capture("webExtensionDenied", host({ method: "extension_command", request: { method: "list" } }, grants.web), 403))
    requireError(await capture("shutdownDenied", host({ method: "chat_request", request: { method: "shutdown" } })))
    assert.deepEqual(await capture("backendError", host({ method: "chat_request", request: { method: "get_access", conversationId: "fixture-conversation" } })), bad(denied))
    assert.deepEqual(await capture("webCreate", host({ method: "web_vendor_create", extensionId: "codex-gateway", repositoryPath }, grants.web)), good(true))
    assert.deepEqual(f.calls.slice(-2).map(c => c.input.request), [{ method: "vendor_conversation", action: "create", extensionId: "codex-gateway", repositoryPath }, { method: "vendor_conversation", action: "authorize", extensionId: "codex-gateway", conversationId: "fixture-conversation" }])
    client = createRemoteHostRuntime(runtime.url, grants.desktop)
    await client.start()
    assert.deepEqual(await capture("desktopCatalog", ext({ method: "list" })), list)
    assert.deepEqual(await capture("agentOpenAfterClientRequest", agent({ method: "open", extensionId: "codex-gateway", conversationId: "fixture-conversation" })), results.headlessOpen.packet)
    const installed = await capture("panelInstall", ext({ method: "install", extensionId: "fixture-panel" }))
    assert.equal(installed.error, null, JSON.stringify(installed.error)); assert.equal(installed.value.entries[1].installed, true)
    const uninstalled = await capture("panelUninstall", ext({ method: "uninstall", extensionId: "fixture-panel" }))
    assert.equal(uninstalled.error, null, JSON.stringify(uninstalled.error)); assert.equal(uninstalled.value.entries[1].installed, false)
    const vendorRemoved = await capture("vendorUninstall", ext({ method: "uninstall", extensionId: "codex-gateway" }))
    assert.equal(vendorRemoved.error, null, JSON.stringify(vendorRemoved.error)); assert.equal(vendorRemoved.value.entries[0].installed, false)
    requireError(await capture("uninstalledVendorCreate", host({ method: "web_vendor_create", extensionId: "codex-gateway", repositoryPath }, grants.web)))
    const vendorInstalled = await capture("vendorInstall", ext({ method: "install", extensionId: "codex-gateway" }))
    assert.equal(vendorInstalled.error, null, JSON.stringify(vendorInstalled.error)); assert.equal(vendorInstalled.value.entries[0].installed, true)
    assert.deepEqual(await capture("catalogFinal", agent({ method: "list" })), list)
    await client.close(); client = undefined
    await runtime.close(); runtime = undefined
    assert.deepEqual(f.calls.at(-1), { url: "/v1/extension/host", authorization: `Bearer ${grants.extension}`, input: { url: null } })
    assert.equal(f.calls.filter(c => c.url === "/v1/extension/host").length, 2)
    assert.equal(f.server.listening, true)
    assert.equal(f.calls.some(c => c.input.request?.method === "shutdown"), false)
    await assert.rejects(agent({ method: "list" }))
    const installedState = JSON.parse(await readFile(join(f.profile, "extensions-installed.json"), "utf8"))
    assert.deepEqual(installedState, { version: 1, installed: ["codex-gateway"] })
    for (const id of ["codex-gateway", "fixture-panel"]) assert.deepEqual((await readdir(join(f.root, "plugins", id, "dist"))).sort(), ["embedded.css", "embedded.js", "plugin.mjs"])
    return { results, calls: f.calls, installedState }
  } finally {
    try { await client?.close() } finally {
      try { if (runtime) await runtime.close(); else if (processOwner) await processOwner.stop() } finally { await f.dispose() }
    }
  }
}

async function startupFailure(implementation) {
  const f = await fixture({ failReserve: true })
  let processOwner
  try {
    let error
    if (implementation === "ts") {
      await assert.rejects(startTS(f), cause => { error = cause; return true })
    } else {
      processOwner = launchRust(f)
      const exit = await deadline(processOwner.exited, "Rust failed startup exit", 25000)
      assert.equal(exit.code, 1, exit.stderr); assert.equal(exit.readyRecords.length, 0)
      error = JSON.parse(exit.stderr.trim().split(/\r?\n/).at(-1))
    }
    checkError(error); assert.deepEqual(error, denied)
    assert.deepEqual(f.calls.map(c => c.url), ["/v1/extension/host", "/v1/models", "/v1/extension/host"])
    assert.deepEqual(f.calls.at(-1).input, { url: null })
    assert.equal(f.server.listening, true)
    await assert.rejects(post(f.agentUrl(), grants.extension, { method: "list" }))
    return { error, calls: f.calls }
  } finally { try { await processOwner?.stop() } finally { await f.dispose() } }
}

test("TS baseline fixture independently proves lifecycle and failure receipts", { timeout: 60000 }, async () => {
  await trace("ts")
  await startupFailure("ts")
})
test("actual Rust process matches TS catalog, control, startup, mutations and shutdown", { timeout: 90000 }, async () => {
  const baseline = await trace("ts")
  const candidate = await trace("rust")
  assert.deepEqual(candidate, baseline)
})
test("actual Rust startup failure preserves exact nested error and detach receipt", { timeout: 60000 }, async () => {
  assert.deepEqual(await startupFailure("rust"), await startupFailure("ts"))
})
