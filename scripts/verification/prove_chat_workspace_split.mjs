/**
 * Reproducible extraction proof: build canonical Chat Workspace sources into a
 * standalone Node 24 module, then run three independent HTTP/SSE clients over
 * ONE real backend owner and ONE isolated Conversation Store.
 *
 * The Session runtime capability is a deterministic test double: this proves
 * the application/transport boundary, NOT provider calls, auth or load balance.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../..", import.meta.url))
const require = createRequire(resolve(root, "host/desktop/package.json"))
const { build } = require("esbuild")
const canonical = resolve(root, "package/chat-workspace")
const backend = resolve(root, "backend")
// Keep the test bundle under the canonical package so import.meta.resolve()
// sees that package's installed runtime assets (tool/token schemas).
const audit = resolve(canonical, ".verify-audit")
await mkdir(audit, { recursive: true })
const output = await mkdtemp(join(audit, "core-package-proof-"))
const scratch = await mkdtemp(join(tmpdir(), "hh-core-shared-state-"))
let host
let server
let otherHost
let otherServer
const controllers = []
const receiveLoops = []
const evidence = {}
const limitations = {}
const cleanupFailures = []

const eventually = async (predicate, message) => {
  for (let i = 0; i < 350; i++) {
    if (predicate()) return
    await new Promise(done => setTimeout(done, 20))
  }
  throw Error("TIMEOUT: " + message)
}

async function subscribe(rootUrl, name) {
  const controller = new AbortController()
  controllers.push(controller)
  const response = await fetch(rootUrl + "events", { signal: controller.signal })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/)
  const reader = response.body.getReader()
  const events = []
  const loop = (async () => {
    const decoder = new TextDecoder()
    let buffer = ""
    for (;;) {
      const packet = await reader.read()
      if (packet.done) break
      buffer += decoder.decode(packet.value, { stream: true })
      let boundary
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = frame.split("\n").filter(line => line.startsWith("data: "))
        if (data.length) events.push(JSON.parse(data.map(line => line.slice(6)).join("\n")))
      }
    }
  })().catch(cause => {
    if (!controller.signal.aborted) throw cause
  })
  receiveLoops.push(loop)
  return { name, events }
}

try {
  const options = {
    platform: "node", format: "esm", target: "node24", bundle: true,
    sourcemap: false, logLevel: "warning",
    alias: {
      "@hh/error-contract": resolve(root, "package/error_contract/error.mjs"),
      "@hh/desktop-protocol": resolve(root, "package/desktop_protocol/src/protocol.public.ts"),
      "@hh/conversation-store": resolve(root, "lib/conversation-store/src/index.ts"),
      "@hh/conversation-history-pager": resolve(root, "package/conversation-history-pager/src/index.ts"),
      "@hh/conversation-timeline/timeline": resolve(root, "package/conversation-timeline/src/timeline.public.ts"),
      "@hh/desktop-event-dispatcher": resolve(root, "package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.ts"),
    },
    nodePaths: [resolve(backend, "node_modules"), resolve(canonical, "node_modules"),
      resolve(root, "host/desktop/node_modules"),
      resolve(root, "lib/mcp-workspace/node_modules"), resolve(root, "lib/session-runtime-v2/node_modules")],
  }
  // Build TWO independently loadable modules; public HTTP has no dependency
  // on the private backend and can be linked only by its request/emit ports.
  // Authoritative original sources, NOT the separately modified Web fork.
  await build({ ...options, stdin: { sourcefile: "proof-core-entry.ts", resolveDir: canonical,
    contents: `export { createDesktopHost } from "../../backend/src/backend/host.public.ts";
export { readConfig } from "../../backend/src/backend/config.ts";
export { createConversationStore } from "../../lib/conversation-store/src/index.ts";` },
    outfile: join(output, "core.mjs") })
  await build({ ...options, entryPoints: [resolve(backend, "src/server.public.ts")],
    outfile: join(output, "transport.mjs") })
  await build({ ...options,
    entryPoints: [resolve(backend, "src/backend/session_row_ram.worker.public.ts")],
    outfile: join(output, "session_row_ram.worker.js") })
  const { createDesktopHost, readConfig, createConversationStore } =
    await import(pathToFileURL(join(output, "core.mjs")).href)
  const { openChatWorkspaceServer } =
    await import(pathToFileURL(join(output, "transport.mjs")).href)
  evidence.node_bundle = "PASS: canonical backend and HTTP transport independently bundled/loaded under Node 24 without Electron"

  const workspace = join(scratch, "repo")
  const assets = join(scratch, "assets")
  await mkdir(workspace, { recursive: true })
  await mkdir(assets, { recursive: true })
  await writeFile(join(assets, "index.html"), "<html><title>Test client</title></html>")
  const config = await readConfig({ root, workspace, databaseRoot: join(scratch, "db"),
    runtimePath: join(root, "configs/runtimev2.toml") }, {
    error: (operation, message) => Error(operation + ": " + message),
    object: value => value !== null && typeof value === "object" && !Array.isArray(value),
  })

  const calls = []
  const events = []
  const queued = []
  let wake
  let sequence = 0
  const emitNative = (source, type, data = {}) => {
    queued.push({ kind: "event", source, type, sequence: ++sequence,
      timestamp_ms: Date.now(), level: 2, references: [], data })
    wake?.(); wake = undefined
  }
  const ok = value => ({ value, error: null })
  const session = { async invoke(name, input) {
    calls.push(name)
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses",
      protocol_id: "openai_responses" } })
    if (name === "build_session_config") return ok({ model: { url: "http://localhost/v1/responses" },
      protocol: {}, tools: {}, context: {}, runtime: {}, conversation: {} })
    if (name === "open_persistent_runtime") return ok({ runtime_id: 1n, next_command_id: 1n })
    if (name === "parse_event") return ok(input.raw)
    if (name === "stream_event") {
      while (queued.length === 0) await new Promise(done => { wake = done })
      return ok(queued.shift())
    }
    if (name === "release_persistent_runtime" || name === "close_runtime") return ok(true)
    if (name === "start_request") emitNative("sessions_v2", "request_start", {
      turn_id: 1, loop_id: "proof-loop" })
    if (name === "cancel_session") {
      emitNative("sessions_v2", "cancel_finished", { command_id: input.command_id })
      emitNative("session_runtime", "command_finished", {
        command_id: input.command_id, command: name, state: "closed" })
      return ok({ command_id: input.command_id, submitted: true })
    }
    emitNative("session_runtime", "command_finished", {
      command_id: input.command_id, command: name })
    return ok({ command_id: input.command_id, state: "streaming", result: name === "request_status"
      ? { turn_id: 1n, model_finished: false, tools_seen: 0n, tools_completed: 0n, next_tool: null }
      : null })
  } }
  const model = { model_id: "proof-model", provider: "openai", name: "Fixture",
    reasoning_efforts: [], context_limit: 10000 }
  const modelLibrary = { async invoke(name) {
    return ok(name === "list_models" ? [model] : model)
  } }
  const database = createConversationStore()
  const registry = { async resolve(capability) { return ok(capability === "database.events"
    ? database : capability === "session.runtime" ? session : modelLibrary) } }
  host = await createDesktopHost(config, registry, event => { events.push(event); server?.emit(event) })
  server = await openChatWorkspaceServer(assets, request => host.request(request))
  const url = server.url.slice(0, -"index.html".length)
  const api = async request => {
    const response = await fetch(url + "api", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ request }) })
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.error, null, JSON.stringify(data.error))
    return data.value
  }
  const bootstrap = await api({ method: "bootstrap" })
  const owner = bootstrap.selectedId
  assert.ok(owner)
  const clients = await Promise.all(["desktop", "web-pc", "mobile"].map(name => subscribe(url, name)))
  for (let i = 0; i < clients.length; i++) {
    const client = clients[i]
    await api({ method: "open", conversationId: owner, viewId: client.name,
      ...(i ? { secondary: true } : {}) })
  }
  evidence.three_clients = "PASS: 3 independent SSE connections and 3 view IDs on ONE backend"
  const sendId = "proof-" + randomUUID()
  const receipt = await api({ method: "send", input: { type: "send", id: sendId,
    conversationId: owner, text: "Single owner, three views",
    items: { model_id: "proof-model", access: "none" } } })
  assert.equal(receipt.accepted, true)
  await eventually(() => calls.filter(name => name === "start_request").length === 1,
    "one native Session start")
  await eventually(() => clients.every(client => client.events.some(event => event.type === "render"
    && event.viewId === client.name && event.change.type === "append"
    && event.change.items?.some(item => item.type === "user" && item.inputId === sendId))),
  "all clients receive own render patches")
  evidence.send_and_sse = "PASS: one Send admitted and one native start; each of 3 SSE clients receives its own render patch"
  for (const client of clients) {
    const snapshot = await api({ method: "resync", conversationId: owner, viewId: client.name })
    assert.equal(snapshot.viewId, client.name)
    assert.equal(snapshot.rows.filter(row => row.type === "user" && row.inputId === sendId).length, 1)
  }
  evidence.resync = "PASS: 3 independent resync snapshots share the same persisted owner and Send ID"
  await api({ method: "release_view", conversationId: owner, viewId: "mobile" })
  assert.equal((await api({ method: "resync", conversationId: owner, viewId: "web-pc" })).viewId,
    "web-pc")
  assert.equal(calls.filter(name => name === "cancel_session").length, 0)
  evidence.view_lifecycle = "PASS: releasing mobile view does not cancel Session or web view"
  // Deliberately expose a real remaining single-Desktop assumption instead of
  // claiming that three *primary* clients are supported today.
  await api({ method: "open", conversationId: owner, viewId: "new-primary" })
  assert.equal(await api({ method: "resync", conversationId: owner, viewId: "desktop" }), null)
  limitations.primary_view = "GAP CONFIRMED: a second primary view replaces the first; needs per-client primary ownership"
  // Stand up a second real backend using a different per-user database root.
  // A backend must not learn another owner's conversation by guessing its ID.
  const workspaceB = join(scratch, "repo-b")
  await mkdir(workspaceB, { recursive: true })
  const configB = await readConfig({ root, workspace: workspaceB, databaseRoot: join(scratch, "db-b"),
    runtimePath: join(root, "configs/runtimev2.toml") }, {
    error: (operation, message) => Error(operation + ": " + message),
    object: value => value !== null && typeof value === "object" && !Array.isArray(value),
  })
  const secondRegistry = { async resolve(capability) { return ok(capability === "database.events"
    ? createDbB : capability === "session.runtime" ? session : modelLibrary) } }
  const createDbB = createConversationStore()
  otherHost = await createDesktopHost(configB, secondRegistry, () => {})
  otherServer = await openChatWorkspaceServer(assets, request => otherHost.request(request))
  const urlB = otherServer.url.slice(0, -"index.html".length)
  const responseB = await fetch(urlB + "api", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ request: { method: "bootstrap" } }) })
  const bootstrapB = (await responseB.json()).value
  assert.notEqual(bootstrapB.selectedId, owner)
  assert.ok(bootstrapB.conversations.every(conversation => conversation.id !== owner))
  const foreign = await fetch(urlB + "api", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ request: { method: "open", conversationId: owner,
      viewId: "foreign-access" } }) })
  const denied = await foreign.json()
  assert.equal(denied.value, null)
  assert.notEqual(denied.error, null)
  evidence.two_owners = "PASS: two simultaneous real backend instances with isolated SQLite roots; foreign conversation ID rejected"
  console.log(JSON.stringify({ pass: true, evidence, limitations, canonicalSources: [
    "backend/src/server.public.ts",
    "backend/src/backend/host.public.ts",
    "backend/src/backend/config.ts",
    "lib/conversation-store/src/index.ts" ] }, null, 2))
} finally {
  for (const controller of controllers) controller.abort()
  await Promise.allSettled(receiveLoops)
  // Close backend before listener to allow durable receipt/Session cleanup.
  try {
    for (const result of await Promise.allSettled([host?.close(), otherHost?.close()])) {
      if (result.status === "rejected") cleanupFailures.push(result.reason)
    }
  } finally {
    try {
      for (const result of await Promise.allSettled([server?.close(), otherServer?.close()])) {
        if (result.status === "rejected") cleanupFailures.push(result.reason)
      }
    }
    finally {
      await rm(output, { recursive: true, force: true })
      await rm(scratch, { recursive: true, force: true })
    }
  }
}
if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "Proof resource cleanup failed")
