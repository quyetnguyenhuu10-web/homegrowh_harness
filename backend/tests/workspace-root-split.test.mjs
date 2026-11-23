import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "smol-toml"

const root = fileURLToPath(new URL("../..", import.meta.url))
const bundle = resolve(root, "backend/dist/runtime.mjs")
const workspaceService = resolve(root, "plugins/chat-workspace/scripts/start-backend.mjs")
const workspaceArtifact = resolve(root, "plugins/chat-workspace/dist/backend/workspace_service.mjs")
const native = parse(readFileSync(resolve(root, "configs/runtimev2.toml"), "utf8"))
  .runtime?.session_runtime_executable?.path
const installed = process.platform === "win32" && typeof native === "string"
  && existsSync(native) && existsSync(workspaceArtifact)
  && existsSync(resolve(root, "plugins/chat-workspace/dist/desktop/index.html"))
const sixFields = ["source", "operation", "type", "message", "data", "causes"]

function assertSixFields(issue) {
  assert.ok(issue && typeof issue === "object")
  assert.deepEqual(Object.keys(issue).sort(), sixFields.slice().sort())
  for (const field of sixFields.slice(0, 4)) assert.equal(typeof issue[field], "string")
  assert.ok(Array.isArray(issue.data))
  assert.ok(Array.isArray(issue.causes))
}

test("Root artifact contains Session/HTTP but none of Workspace's repository, permission or model owners", () => {
  const code = readFileSync(bundle, "utf8")
  assert.match(code, /function createDesktopHost\(/)
  assert.match(code, /function createWorkspaceHttpRpc\(/)
  assert.doesNotMatch(code, /function openWorkspaceBackendRpc\(/)
  assert.doesNotMatch(code, /workspace_service\.mjs/)
  assert.doesNotMatch(code, /requireWorkspace\(\)\.call\("executor\.start"/)
  assert.doesNotMatch(code, /requireWorkspace\(\)\.call\("executor\.close"/)
  assert.match(code, /"fonts\.http"/)
  for (const symbol of [
    "function createHostModels(", "function openWorkspaceRepositoryStore(",
    "function createWorkspacePermissionOwner(", "function createWorkspaceToolPolicyOwner(",
    "function runWorkspaceToolDispatchService(",
    "function readWorkspacePermissionOptions(", "function deleteIndexedConversationPair(",
  ]) assert.equal(code.includes(symbol), false, `Root bundled Workspace implementation: ${symbol}`)
})

test("Root HTTP preserves native/SQLite while Chat direct API owns explorer, MCP, model and Undo", {
  skip: !installed && "Installed Windows native runtime and Workspace service required",
  timeout: 60000,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "hh-root-workspace-split-"))
  const databaseRoot = join(temp, "database")
  const workspaceRoot = databaseRoot + "-workspace"
  const repositoryPath = join(temp, "repository")
  let child, workspaceChild, stderr = ""
  let confirmChatControl
  const chatControlReady = new Promise(done => { confirmChatControl = done })
  let shutdownTimer
  try {
    await Promise.all([mkdir(databaseRoot), mkdir(workspaceRoot), mkdir(repositoryPath)])
    const catalog = new DatabaseSync(join(databaseRoot, "catalog.sqlite"))
    try {
      catalog.exec(`PRAGMA journal_mode=DELETE;
        CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, database_file TEXT NOT NULL);
        CREATE TABLE legacy_migration_receipts (id TEXT PRIMARY KEY NOT NULL, source_path TEXT NOT NULL);`)
    } finally { catalog.close() }
    const links = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"))
    try {
      links.exec(`PRAGMA journal_mode=DELETE;
        CREATE TABLE repository_links (conversation_id TEXT PRIMARY KEY NOT NULL,
          repository_path TEXT NOT NULL, repository_file TEXT NOT NULL,
          model_directory TEXT NOT NULL, chat_vendor_extension_id TEXT);`)
    } finally { links.close() }

    // This integration exercises Root/Chat transport, not external MCP peers.
    // The developer's configured MCP servers may need 30s each to reconnect,
    // which would make mcp_list timing depend on unrelated machine state.
    const isolatedMcp = join(temp, "mcp.toml")
    await writeFile(isolatedMcp, "[mcpServers]\n")

    // Desktop protocol requires an explicit 72-character Host capability.
    const grant = "a".repeat(72)
    const env = { ...process.env,
      HH_WORKSPACE_HOST_STDIN: "1", HH_DESKTOP_ROOT: root,
      HH_DESKTOP_WORKSPACE: repositoryPath, HH_DESKTOP_CONVERSATION: "new",
      HH_DESKTOP_DATABASE_ROOT: databaseRoot,
      HH_DESKTOP_RUNTIME: resolve(root, "configs/runtimev2.toml"),
      HH_DESKTOP_MCP_CONFIG: isolatedMcp,
      HH_CHAT_MCP_CONFIG_PATH: isolatedMcp,
      // Chat selects and opens its own local state; the Root bootstrap does
      // not contain any repository, runtime or SQLite filesystem paths.
      HH_CHAT_APP_ROOT: root,
      HH_CHAT_WORKSPACE_ROOT: workspaceRoot,
      HH_CHAT_INITIAL_REPOSITORY: repositoryPath,
    }
    for (const key of ["ELECTRON_RUN_AS_NODE", "HH_CHAT_GATEWAY_OWNER_TOKEN",
      "HH_CHAT_REMOTE_LAN_IP", "HH_CHAT_REMOTE_PORT"]) delete env[key]
    child = spawn(process.execPath, [resolve(root, "backend/scripts/start.mjs")], {
      cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    })
    child.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-16000) })
    const readiness = new Promise((done, fail) => {
      let stdout = ""
      child.once("error", fail)
      child.once("exit", (code, signal) => fail(
        Error(`Root exited before ready (${code}, ${signal}): ${stderr}`)))
      child.stdout.on("data", chunk => {
        stdout += String(chunk)
        for (;;) {
          const end = stdout.indexOf("\n")
          if (end < 0) break
          const frame = stdout.slice(0, end)
          stdout = stdout.slice(end + 1)
          try {
            const packet = JSON.parse(frame)
            if (packet.type === "root_ready") {
              assert.ok(!workspaceChild, "Root must only announce root_ready once")
              const rootUrl = new URL(packet.url)
              assert.equal(rootUrl.hostname, "127.0.0.1")
              workspaceChild = spawn(process.execPath, [workspaceService,
                "--root-url", new URL("/v1/workspace", rootUrl).href], {
                cwd: root, env: { ...env, ELECTRON_RUN_AS_NODE: "1", HH_CHAT_HOST_GRANT: grant },
                windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
              })
              let diagnostic = ""
              workspaceChild.stderr.on("data", chunk => { diagnostic += String(chunk) })
              let chatStdout = ""
              workspaceChild.stdout.on("data", chunk => {
                chatStdout += String(chunk)
                for (;;) {
                  const newline = chatStdout.indexOf("\n")
                  if (newline < 0) break
                  const frame = chatStdout.slice(0, newline)
                  chatStdout = chatStdout.slice(newline + 1)
                  try {
                    const message = JSON.parse(frame)
                    if (message.type === "chat_control_ready") confirmChatControl(message.url)
                  } catch (cause) { fail(cause) }
                }
              })
              workspaceChild.once("error", fail)
              workspaceChild.once("exit", (code, signal) => fail(Error(
                `Standalone Workspace service exited before Root bootstrap: ${code} ${signal} ${diagnostic}; ROOT: ${stderr}`)))
              continue
            }
            if (packet.type === "workspace_ready") done(packet)
            else fail(Error("Unexpected Root readiness descriptor"))
          } catch (cause) { fail(cause) }
        }
      })
    })
    const ready = await Promise.race([readiness, new Promise((_, fail) => {
      shutdownTimer = setTimeout(() => fail(Error(`Root readiness timeout: ${stderr}`)), 35000)
    })])
    clearTimeout(shutdownTimer)
    shutdownTimer = undefined
    assert.equal(ready.type, "workspace_ready")
    const url = new URL(ready.url)
    assert.equal(url.hostname, "127.0.0.1")
    assert.equal(url.pathname, "/index.html")
    assert.ok(Number(url.port) > 0)
    const api = new URL("./api", url)
    const chatControlUrl = await Promise.race([chatControlReady, new Promise((_, fail) =>
      setTimeout(() => fail(Error("Chat Host control readiness timeout")), 12000))])
    assert.equal(new URL(chatControlUrl).pathname, "/v1/models")
    // The actual Desktop connection owner must attach to these independently
    // started processes without owning their lifetimes.
    const { createDesktopHostWorkspaceRuntime } = await import(
      "../../host/desktop/src/desktop_host.workspace_runtime.support_public.ts")
    let connectedUrl = ""
    const runtime = createDesktopHostWorkspaceRuntime({
      root, argument: key => ({ "--backend-url": url.href,
        "--chat-model-url": chatControlUrl })[key],
      modelRegistrationGrant: grant, getChatUrl: () => connectedUrl,
      loadWorkspacePlugin: async () => ({ manifest: {
        id: "chat-workspace", capabilities: { provides: [{ capability: "workspace.chat" }] },
      } }),
      invoke: async () => ({ pluginId: "chat-workspace",
        runtimeEntry: "backend/dist/main.mjs", rendererEntry: "dist/desktop/index.html",
        embeddedScript: "main.js", embeddedStyle: "main.css" }),
      resultError: cause => ({ value: null, error: cause }),
      protocol: {
        error: (_operation, message) => Error(message),
        object: value => value !== null && typeof value === "object" && !Array.isArray(value),
      },
    })
    const attachment = await runtime.launchWorkspace()
    connectedUrl = attachment.url
    assert.equal(attachment.url, url.href)
    assert.equal((await runtime.sendChat({ method: "models_refresh" })).error, null)
    const post = async request => {
      const response = await fetch(api, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request }), signal: AbortSignal.timeout(10000) })
      const result = await response.json()
      assert.equal(response.status, 200, `API ${request.method}: ${JSON.stringify(result.error)}`)
      assert.equal(result.error, null, `${request.method}: ${JSON.stringify(result.error)}`)
      return result.value
    }
    // Chat-owned Desktop commands go through the authenticated Chat Host
    // listener. Root /api owns native Session, flat SQLite and history only.
    const chatApi = new URL("/v1/chat/requests", chatControlUrl)
    const chatRequestPacket = async request => {
      const response = await fetch(chatApi, { method: "POST", headers: {
        "Content-Type": "application/json", "x-hh-chat-host": grant,
      }, body: JSON.stringify({ request }), signal: AbortSignal.timeout(10000) })
      const result = await response.json()
      assert.equal(response.status, 200, `${request.method}: ${JSON.stringify(result.error)}`)
      return result
    }
    const chatRequest = async request => {
      const result = await chatRequestPacket(request)
      assert.equal(result.error, null, `${request.method}: ${JSON.stringify(result.error)}`)
      return result.value
    }

    const bootstrap = await post({ method: "bootstrap" })
    assert.equal(bootstrap.conversations.length, 1)
    assert.equal(bootstrap.selectedId, bootstrap.conversations[0].id)
    assert.ok(Array.isArray(bootstrap.models))
    // MCP manager and connection catalog are accessed through Chat's own
    // authenticated Desktop endpoint, without Root reverse RPC.
    const mcp = await chatRequest({ method: "mcp_list" })
    assert.ok(Number.isSafeInteger(mcp.revision))
    assert.ok(Array.isArray(mcp.servers))
    const selected = bootstrap.selectedId
    const initial = await post({ method: "open", conversationId: selected, viewId: "split-root-test" })
    assert.equal(typeof initial.model_id, "string")

    // The Chat-local File Explorer must resolve paths against the exact
    // conversation repository, preserving directory metadata and rejecting
    // traversal through an unrelated real directory.
    const entries = await chatRequest({ method: "list_directory", conversationId: selected,
      path: repositoryPath })
    assert.ok(Array.isArray(entries))
    assert.deepEqual(entries, [], "Fresh Chat-owned repository should be empty")
    const nativeExplorer = await runtime.sendChat({ method: "list_directory", conversationId: selected,
      path: repositoryPath })
    assert.equal(nativeExplorer.error, null, JSON.stringify(nativeExplorer.error))
    assert.deepEqual(nativeExplorer.value, entries,
      "Desktop Host must send File Explorer through Chat's authenticated command endpoint")
    const outside = await chatRequestPacket({ method: "list_directory", conversationId: selected,
      path: databaseRoot })
    assert.equal(outside.value, null)
    assertSixFields(outside.error)
    assert.equal(outside.error.operation, "repository.list_directory")

    // Vendor operations belong to the authenticated Chat Host listener, not
    // Root /api -> host.authorize -> Chat reverse RPC. Trace the actual
    // Desktop transport of a real vendor creation without recording secrets.
    const extensionId = "split-vendor"
    const vendor = (action, fields = {}) => ({ method: "vendor_conversation",
      action, extensionId, ...fields })
    const unregisteredRepository = join(temp, "unregistered-repository")
    await mkdir(unregisteredRepository)
    const unknownRepo = await runtime.sendChat(vendor("create", {
      repositoryPath: unregisteredRepository }))
    assert.equal(unknownRepo.value, null)
    assertSixFields(unknownRepo.error)
    assert.equal(unknownRepo.error.operation, "vendor_conversation")
    const unauthorizedHost = await fetch(chatApi, { method: "POST", headers: {
      "Content-Type": "application/json", "x-hh-chat-host": "b".repeat(72),
    }, body: JSON.stringify({ request: vendor("list", { repositoryPath }) }),
    signal: AbortSignal.timeout(10000) })
    assert.equal(unauthorizedHost.status, 403)
    const unauthorizedPacket = await unauthorizedHost.json()
    assert.equal(unauthorizedPacket.value, null)
    assertSixFields(unauthorizedPacket.error)
    assert.equal(unauthorizedPacket.error.operation, "host_authorize")

    const vendorPaths = []
    const originalFetch = globalThis.fetch
    let vendorCreated
    try {
      globalThis.fetch = (input, init) => {
        const target = new URL(typeof input === "string" ? input
          : input instanceof URL ? input.href : input.url)
        vendorPaths.push(target.pathname)
        return originalFetch(input, init)
      }
      const packet = await runtime.sendChat(vendor("create", { repositoryPath }))
      assert.equal(packet.error, null, JSON.stringify(packet.error))
      vendorCreated = packet.value
    } finally { globalThis.fetch = originalFetch }
    assert.deepEqual(vendorPaths, ["/v1/chat/requests"],
      "Desktop vendor creation must never enter Root /api or its reverse host.authorize RPC")
    assert.match(vendorCreated.conversationId, /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/)
    const vendorId = vendorCreated.conversationId
    assert.notEqual(vendorId, selected)

    // Installation ACK is not enough: independently verify both durable
    // stores and demand a Root native owner by opening the newly created ID.
    const flatIndex = new DatabaseSync(join(databaseRoot, "catalog.sqlite"), { readOnly: true })
    const vendorLinks = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"), { readOnly: true })
    try {
      assert.equal(flatIndex.prepare("SELECT id FROM conversations WHERE id=?")
        .get(vendorId)?.id, vendorId)
      const link = vendorLinks.prepare(`SELECT repository_path, chat_vendor_extension_id
        FROM repository_links WHERE conversation_id=?`).get(vendorId)
      assert.equal(link?.repository_path, repositoryPath)
      assert.equal(link?.chat_vendor_extension_id, extensionId)
    } finally { flatIndex.close(); vendorLinks.close() }
    const vendorCatalog = await post({ method: "bootstrap" })
    const vendorRow = vendorCatalog.conversations.find(item => item.id === vendorId)
    assert.equal(vendorRow?.repositoryPath, repositoryPath)
    assert.deepEqual(vendorRow?.chat_vendor, { extension_id: extensionId })
    const vendorOpened = await post({ method: "open", conversationId: vendorId,
      viewId: "vendor-root-owner-test" })
    assert.equal(typeof vendorOpened.model_id, "string",
      "Root must have installed the native Session owner, not merely a catalog projection")

    const vendorListed = await runtime.sendChat(vendor("list", { repositoryPath }))
    assert.equal(vendorListed.error, null, JSON.stringify(vendorListed.error))
    assert.deepEqual(vendorListed.value.map(item => item.id), [vendorId])
    const queried = await chatRequest(vendor("query"))
    assert.deepEqual(queried.map(item => item.id), [vendorId],
      "Canonical vendor query must filter by extension even without a repository")
    const repositoryQuery = await chatRequest(vendor("query", { repositoryPath }))
    assert.deepEqual(repositoryQuery.map(item => item.id), [vendorId])
    assert.deepEqual(await chatRequest(vendor("query", {
      repositoryPath: unregisteredRepository })), [])
    const repositories = await chatRequest(vendor("repositories"))
    assert.ok(repositories.some(item => item.path === repositoryPath))
    const authorized = await chatRequest(vendor("authorize", { conversationId: vendorId,
      hostAuthorization: "b".repeat(72) }))
    assert.equal(authorized.id, vendorId)
    assert.deepEqual(authorized.chat_vendor, { extension_id: extensionId })
    assert.equal(await chatRequest(vendor("title", { conversationId: vendorId })), vendorRow.title)
    // An intentionally false JSON credential with a valid ephemeral HTTP
    // grant must succeed: the legacy Root reverse host.authorize would reject.
    assert.deepEqual((await chatRequest(vendor("list", {
      repositoryPath, hostAuthorization: "b".repeat(72) }))).map(item => item.id), [vendorId])
    const wrongExtension = await chatRequestPacket({ method: "vendor_conversation",
      action: "authorize", extensionId: "foreign-vendor", conversationId: vendorId })
    assert.equal(wrongExtension.value, null)
    assertSixFields(wrongExtension.error)
    assert.equal(wrongExtension.error.operation, "vendor_conversation")
    const ordinaryOwner = await chatRequestPacket(vendor("authorize", { conversationId: selected }))
    assert.equal(ordinaryOwner.value, null)
    assertSixFields(ordinaryOwner.error)
    assert.equal(ordinaryOwner.error.operation, "vendor_conversation")
    assert.deepEqual(await chatRequest({ method: "vendor_conversation", action: "query",
      extensionId: "foreign-vendor" }), [])

    const vendorDeleted = await post({ method: "delete_conversation", conversationId: vendorId })
    assert.equal(vendorDeleted.deletedId, vendorId)
    assert.ok(!(await post({ method: "bootstrap" })).conversations.some(item => item.id === vendorId))
    await attachment.close()
    assert.equal(child.exitCode, null, "Disconnecting Desktop must not terminate Root")
    assert.equal(workspaceChild.exitCode, null, "Disconnecting Desktop must not terminate Chat")

    // Pre-split Root owns only the archived manifest bytes. The actual repo
    // and native edit_file are Chat-local, even when Root and Chat are on the
    // same development machine. The reverse update must reach the original
    // EventPort/DB pipeline before Undo reports completion.
    const original = "BEFORE_ORIGINAL_UNDO"
    const changed = "AFTER_ORIGINAL_UNDO"
    const file = join(repositoryPath, "historical-undo.txt")
    await writeFile(file, changed)
    const undoSend = "old_undo_test"
    const archivePath = join(databaseRoot, selected, "undo", undoSend)
    await mkdir(archivePath, { recursive: true })
    await writeFile(join(archivePath, "manifest.json"), JSON.stringify({
      version: 1, conversationId: selected, sendId: undoSend, repository: repositoryPath,
      files: [{ path: "historical-undo.txt", edits: 1, additions: 1, deletions: 1 }],
      edits: [{ path: file, old_content: original, new_content: changed, done: false }],
      undo: { status: "idle", history: [], attempts: [], remaining: 1 },
    }))
    const undoReply = await chatRequest({ method: "undo_files", conversationId: selected, sendId: undoSend })
    assert.deepEqual(undoReply, { accepted: true, sendId: undoSend })
    assert.equal(await readFile(file, "utf8"), original,
      "Only the real Chat-local native edit_file may perform Undo")
    const chatManifest = JSON.parse(await readFile(join(workspaceRoot, selected,
      "undo", undoSend, "manifest.json"), "utf8"))
    assert.equal(chatManifest.undo.status, "completed",
      "Chat must persist its own confirmed Undo manifest")
    assert.equal(JSON.parse(await readFile(join(archivePath, "manifest.json"), "utf8")).undo.status,
      "idle", "Historical Root manifest is read-only")

    const created = await post({ method: "create", repositoryPath })
    assert.equal(created.repositoryPath, repositoryPath)
    assert.notEqual(created.id, selected)
    const assertIndices = (id, exists) => {
      const rootIndex = new DatabaseSync(join(databaseRoot, "catalog.sqlite"), { readOnly: true })
      const chatIndex = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"), { readOnly: true })
      try {
        assert.equal(!!rootIndex.prepare("SELECT id FROM conversations WHERE id=?").get(id), exists,
          "Root flat owner must have the requested state")
        assert.equal(!!chatIndex.prepare("SELECT conversation_id FROM repository_links WHERE conversation_id=?").get(id),
          exists, "Chat Workspace repository link must have the requested state")
      } finally { rootIndex.close(); chatIndex.close() }
    }
    assertIndices(created.id, true)
    const before = await post({ method: "bootstrap" })
    assert.equal(before.conversations.length, 2)
    assert.ok(before.conversations.some(row => row.id === created.id))
    assert.equal(typeof await chatRequest({ method: "get_access", conversationId: created.id }), "string")
    assert.equal(await chatRequest({ method: "set_permission", conversationId: created.id,
      field: "host_loopback", value: false }), true)
    assert.equal(await chatRequest({ method: "get_host_loopback", conversationId: created.id }), false)
    // Root MUST refuse model commands, even when presented with a valid grant.
    const rootModelResponse = await fetch(api, { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "models_refresh", hostAuthorization: grant } }),
      signal: AbortSignal.timeout(10000) })
    assert.equal(rootModelResponse.status, 404)
    // Model management travels straight from Host to Chat's own HTTP listener.
    const chatPost = async (request, capability = grant) => {
      const response = await fetch(chatControlUrl, { method: "POST",
        headers: { "Content-Type": "application/json", "x-hh-chat-host": capability },
        body: JSON.stringify({ request }), signal: AbortSignal.timeout(10000) })
      return { status: response.status, packet: await response.json() }
    }
    const denied = await chatPost({ method: "models_refresh" }, "b".repeat(72))
    assert.equal(denied.status, 403)
    assert.equal(denied.packet.value, null)
    assert.equal(denied.packet.error.operation, "host_authorize")
    const { status, packet: modelsResult } = await chatPost({ method: "models_refresh" })
    assert.equal(status, 200)
    assert.equal(modelsResult.error, null)
    const models = modelsResult.value
    assert.ok(Array.isArray(models.models), "Workspace model owner must return the live Session catalog")
    const reserve = await chatPost({ method: "models_reserve",
      namespaces: [{ extensionId: "test-provider", prefixes: ["test/"] }] })
    assert.equal(reserve.packet.error, null)
    assert.equal(reserve.packet.value.reserved, 1)
    const registration = await chatPost({ method: "models_register", extensionId: "test-provider",
      models: [{ model_id: "test/extension", provider_id: "test-provider",
        name: "Test extension", active_endpoint: "http://127.0.0.1:20128/v1/responses",
        credential_id: "test-provider/local", transport_id: "http_sse",
        protocol_id: "mock_responses", context_limit: 16000, compact_threshold: 12000,
        include_thinking_in_history: false, reasoning_efforts: [] }] })
    assert.equal(registration.packet.error, null, JSON.stringify(registration.packet.error))
    assert.equal(registration.packet.value.models, 1)
    assert.ok((await post({ method: "bootstrap" })).models.some(model => model.model_id === "test/extension"),
      "Read-only Root projection must consume Chat's confirmed model_catalog event")
    const removal = await chatPost({ method: "models_unregister", extensionId: "test-provider" })
    assert.equal(removal.packet.error, null)
    assert.equal(removal.packet.value.removed, true)
    assert.ok(!(await post({ method: "bootstrap" })).models.some(model => model.model_id === "test/extension"))

    // Authenticated Root font route forwards bytes to Workspace's owner over
    // private RPC; the physical font manifest is never instantiated in Root.
    const fontsUrl = new URL("./fonts", url)
    const listed = await fetch(fontsUrl)
    const fonts = await listed.json()
    assert.equal(listed.status, 200, JSON.stringify(fonts))
    assert.deepEqual(fonts.value, [])
    const bytes = Buffer.from([0, 1, 0, 0, 1, 2, 3, 4])
    const upload = await fetch(new URL("./font-upload?name=test.ttf", url), {
      method: "POST", body: bytes, signal: AbortSignal.timeout(10000),
    })
    const uploaded = await upload.json()
    assert.equal(upload.status, 200, JSON.stringify(uploaded))
    assert.equal(uploaded.error, null, JSON.stringify(uploaded.error))
    const id = uploaded.value.id
    assert.match(id, /^[a-f0-9]{64}$/)
    const asset = await fetch(new URL(`./font/${id}`, url))
    assert.equal(asset.status, 200)
    assert.deepEqual(Buffer.from(await asset.arrayBuffer()), bytes)
    const removed = await fetch(new URL(`./font/${id}`, url), { method: "DELETE" })
    assert.equal(removed.status, 200)

    // Force a REAL Root flat-directory validation failure, not a mocked
    // Workspace unlink error. Chat must preserve its link while Root refuses.
    const flatPath = join(databaseRoot, created.id)
    const heldFlatPath = flatPath + "-held"
    await rename(flatPath, heldFlatPath)
    try {
      const rejected = await fetch(api, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method: "delete_conversation", conversationId: created.id } }) })
      const denial = await rejected.json()
      assert.equal(denial.value, null)
      assertSixFields(denial.error)
      assertIndices(created.id, true)
    } finally { await rename(heldFlatPath, flatPath) }
    const deleted = await post({ method: "delete_conversation", conversationId: created.id })
    assert.equal(deleted.deletedId, created.id)
    assertIndices(created.id, false)
    const after = await post({ method: "bootstrap" })
    assert.equal(after.conversations.length, 1)
    assert.equal(after.conversations[0].id, selected)
    // Chat owns permission validation, including the failure after Root flat
    // deletion. Root must not re-enter a repository permission RPC.
    const fault = await chatRequestPacket({ method: "get_access", conversationId: created.id })
    assert.equal(fault.value, null)
    assertSixFields(fault.error)
    assert.equal(fault.error.operation, "permission.request")
    console.log("Root flat identity + Workspace-owned create/delete via HTTP, including Root-failure gate PASS")
  } finally {
    if (shutdownTimer) clearTimeout(shutdownTimer)
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      const terminated = await Promise.race([
        new Promise(done => child.once("exit", () => done(true))),
        new Promise(done => setTimeout(() => done(false), 12000)),
      ])
      if (!terminated) child.kill()
      assert.ok(terminated, `Root must close on parent stdin EOF. Root diagnostics: ${stderr}`)
    }
    if (workspaceChild && workspaceChild.exitCode === null && workspaceChild.signalCode === null) {
      const stopped = await Promise.race([
        new Promise(done => workspaceChild.once("exit", () => done(true))),
        new Promise(done => setTimeout(() => done(false), 4000)),
      ])
      if (!stopped) workspaceChild.kill()
    }
    await rm(temp, { recursive: true, force: true })
  }
})
