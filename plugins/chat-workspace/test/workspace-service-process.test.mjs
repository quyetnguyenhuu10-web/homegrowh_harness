import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve, join } from "node:path"
import { test } from "node:test"
import { createNativeFileLockClient, isFileLockContention } from
  "../../../package/native-file-lock/dist/index.js"
import { resolveChatTerminalDirectory } from "../scripts/chat-terminal-logs.mjs"

const repository = resolve(import.meta.dirname, "../../..")
const entry = resolve(repository, "plugins/chat-workspace/dist/backend/workspace_service.mjs")
const nativePath = /tool_runtime_executable\s*=\s*\{\s*path\s*=\s*'([^']+)'/
  .exec(await readFile(resolve(repository, "configs/runtimev2.toml"), "utf8"))?.[1]
const original = error => error && typeof error === "object"
  && Object.keys(error).sort().join(",") === "causes,data,message,operation,source,type"
const extension = { model_id: "workspace-connector/example", name: "Workspace Extension",
  credential_id: "workspace-connector/demo", provider_id: "workspace-connector",
  active_endpoint: "http://127.0.0.1:19011/v1/responses", protocol_id: "openai_responses",
  transport_id: "http_sse", context_limit: 4096, compact_threshold: 2048,
  include_thinking_in_history: false, reasoning_efforts: ["medium"],
  reasoning_effort: "medium" }

test("terminal logs are confined to Chat storage and reject escaped or redirected paths", async () => {
  const base = await mkdtemp(join(tmpdir(), "hh-chat-terminal-path-"))
  try {
    const chat = join(base, "chat-workspace")
    const local = join(chat, "c1")
    const rootFlat = join(base, "root-history", "c1")
    await Promise.all([mkdir(local, { recursive: true }),
      mkdir(rootFlat, { recursive: true })])
    assert.equal(await resolveChatTerminalDirectory(chat, "c1",
      { modelDirectory: local }), local)
    const terminalLogs = join(local, "terminal_logs")
    await mkdir(terminalLogs)
    await writeFile(join(terminalLogs, "probe.log"), "Chat-owned terminal data")
    assert.equal(await readFile(join(terminalLogs, "probe.log"), "utf8"),
      "Chat-owned terminal data")
    await assert.rejects(resolveChatTerminalDirectory(chat, "c1",
      { modelDirectory: rootFlat }), issue =>
      issue?.operation === "executor_terminal_logs")
    await assert.rejects(resolveChatTerminalDirectory(chat, "../c1",
      { modelDirectory: local }), issue =>
      issue?.operation === "executor_terminal_logs")
    const escape = join(chat, "c2")
    try {
      await symlink(rootFlat, escape, process.platform === "win32" ? "junction" : "dir")
    } catch (cause) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(cause?.code)) throw cause
    }
    if (existsSync(escape))
      await assert.rejects(resolveChatTerminalDirectory(chat, "c2",
        { modelDirectory: escape }), issue =>
        issue?.operation === "executor_terminal_logs")
    await rm(terminalLogs, { recursive: true })
    try {
      await symlink(rootFlat, terminalLogs, process.platform === "win32" ? "junction" : "dir")
    } catch (cause) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(cause?.code)) throw cause
    }
    if (existsSync(terminalLogs))
      await assert.rejects(resolveChatTerminalDirectory(chat, "c1",
        { modelDirectory: local }), issue =>
        issue?.operation === "executor_terminal_logs")
  } finally { await rm(base, { recursive: true, force: true }) }
})

async function fixture(fn, cid = "c1", nativeExecutable = nativePath) {
  const root = await mkdtemp(join(tmpdir(), "hh-workspace-service-process-"))
  const workspaceRoot = join(root, "metadata")
  const databaseRoot = join(root, "database")
  const localRepository = join(root, "repo")
  let child
  let server
  let listening
  let result
  let streamSubscriber
  try {
    await Promise.all([mkdir(join(root, "configs")),
      mkdir(databaseRoot), mkdir(localRepository), mkdir(join(workspaceRoot, cid), { recursive: true })])
    await writeFile(join(localRepository, "hello.txt"), "workspace service real read\n")
    await writeFile(join(root, "configs/chat-workspace.toml"),
      `[storage]\nworkspace_db_directory = "${join(root, "foreign-workspace-not-mounted").replaceAll("\\", "/")}"\n`)
    // Root's catalog.sqlite may be on another machine. Chat bootstrap is
    // intentionally NOT given or allowed to open its physical SQLite path.
    const metadata = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"))
    metadata.exec("PRAGMA journal_mode=DELETE; CREATE TABLE repository_links (conversation_id TEXT PRIMARY KEY NOT NULL, repository_path TEXT NOT NULL, repository_file TEXT NOT NULL, model_directory TEXT NOT NULL, chat_vendor_extension_id TEXT) STRICT;")
    const directory = join(workspaceRoot, cid)
    const repositoryFile = join(directory, "repo.json")
    await writeFile(repositoryFile, JSON.stringify({ conversation_id: cid,
      database_file: "conversation.db", repository: {
        path: localRepository, access: "none",
        filesystem_access: "read_write", network_access: "none",
      } }))
    metadata.prepare("INSERT INTO repository_links VALUES (?,?,?,?,?)").run(cid,
      localRepository, repositoryFile, directory, null)
    metadata.close()

    const pending = new Map()
    const requests = []
    const events = []
    const reverseHooks = {}
    const queued = []
    const hostGrant = randomBytes(36).toString("hex")
    const streamEpoch = randomBytes(16).toString("hex")
    const streamFrames = []
    let stdout = "", stdoutTail = "", stderr = "", sequence = 0
    let exited = false
    let resolveChatControl
    const chatControlReady = new Promise(resolve => { resolveChatControl = resolve })
    result = (res, value, issue = null) => {
      res.writeHead(issue ? 500 : 200, { "content-type": "application/json" })
      res.end(JSON.stringify({ value: issue ? null : value, error: issue }))
    }
    const flat = () => [{ id: cid, title: "Test",
      directory: join(databaseRoot, cid), databaseFile: "conversation.db" }]
    const reverse = async (op, args) => {
      requests.push({ op, args })
      if (op === "root.conversation.list") return flat()
      if (op === "root.model.invoke") {
        const value = args.name === "list_models"
          ? [{ model_id: "test-model", provider: "openai", name: "Test Model",
            reasoning_efforts: ["medium"], context_limit: 30000 }]
          : { model_id: "test-model", provider: "openai", name: "Test Model",
            reasoning_efforts: ["medium"], reasoning_effort: "medium", context_limit: 30000 }
        return { value, error: null }
      }
      if (op === "root.request") return { uiPreferences: {} }
      if (op === "root.tool.progress") return true
      if (op === "root.database.invoke") {
        assert.equal(args.conversationId, cid, "Root database receives only logical conversation identity")
        assert.ok(args.input && typeof args.input === "object")
        for (const forbidden of ["directory", "file", "protocol_registry_path"])
          assert.equal(Object.hasOwn(args.input, forbidden), false,
            "Chat cannot forward a local " + forbidden + " into the remote Root database")
        assert.ok(["stage_session_delivery_chunk", "commit_session_delivery"]
          .includes(args.name), "Unexpected Root DB operation in terminal smoke: " + args.name)
        // Root is an independent remote DB owner. This fake acknowledges the
        // exact normal terminal/Session delivery contract without opening one
        // SQLite file or creating a Root conversation folder in Chat.
        return { value: true, error: null }
      }
      throw { source: "test_root", operation: op, type: "protocol_error",
        message: "Unexpected Workspace reverse capability", data: [], causes: [] }
    }
    server = createServer(async (req, res) => {
      try {
        if (req.method === "GET" && req.url === "/session-events") {
          const after = req.headers["last-event-id"]
          const position = after === undefined ? 0
            : streamFrames.findIndex(frame => frame.id === after) + 1
          if (after !== undefined && position === 0) {
            res.writeHead(409, { "x-hh-session-stream-state": "gap" }).end()
            return
          }
          res.writeHead(200, { "content-type": "text/event-stream" })
          res.flushHeaders()
          streamSubscriber = res
          for (const frame of streamFrames.slice(position)) res.write(frame.data)
          res.once("close", () => {
            if (streamSubscriber === res) streamSubscriber = undefined
          })
          return
        }
        if (!["/v1/workspace", "/v1/session/send"].includes(req.url) || req.method !== "POST")
          throw Error("Unexpected Workspace route")
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const packet = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        if (req.url === "/v1/session/send") {
          requests.push({ op: "session.send.http", args: packet })
          if (!reverseHooks.send) throw Error("Unexpected Session Send HTTP request")
          result(res, await reverseHooks.send(packet))
          return
        }
        if (packet.type === "poll") {
          if (queued.length) result(res, queued.shift())
          else listening = res
        } else if (packet.type === "reply") {
          const waiter = pending.get(packet.id)
          if (!waiter) throw Error("Unknown Workspace command response " + packet.id)
          pending.delete(packet.id)
          if (packet.error) waiter.reject(packet.error)
          else waiter.resolve(packet.value)
          result(res, true)
        } else if (packet.type === "reverse") {
          result(res, await reverse(packet.op, packet.args))
        } else if (packet.type === "event") {
          events.push({ event: packet.name, payload: packet.payload })
          result(res, true)
        } else throw Error("Invalid Workspace HTTP packet")
      } catch (cause) {
        result(res, null, original(cause) ? cause : {
          source: "test_root", operation: "workspace_http", type: "protocol_error",
          message: String(cause), data: [], causes: [],
        })
      }
    })
    await new Promise(done => server.listen(0, "127.0.0.1", done))
    const port = server.address().port
    const publishStream = envelope => {
      const id = `${streamEpoch}.${streamFrames.length + 1}`
      const data = `id: ${id}\ndata: ${JSON.stringify(envelope)}\n\n`
      streamFrames.push({ id, data })
      streamSubscriber?.write(data)
    }
    child = spawn(process.execPath, [entry, "--root-url",
      `http://127.0.0.1:${port}/v1/workspace`], {
      cwd: repository, windowsHide: true, env: { ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        HH_CHAT_APP_ROOT: root,
        HH_CHAT_WORKSPACE_ROOT: workspaceRoot,
        HH_CHAT_RUNTIME_PATH: resolve(repository, "configs/runtimev2.toml"),
        HH_CHAT_PROTOCOL_PATH: resolve(repository, "configs/model_protocol.json"),
        HH_CHAT_NATIVE_EXECUTABLE: nativeExecutable,
        HH_CHAT_INITIAL_REPOSITORY: localRepository,
        HH_CHAT_HOST_GRANT: hostGrant,
      }, stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", chunk => {
      stdout += String(chunk)
      stdoutTail += String(chunk)
      const lines = stdoutTail.split(/\r?\n/)
      stdoutTail = lines.pop()
      for (const line of lines) {
        let packet
        try { packet = JSON.parse(line) } catch { continue }
        if (packet?.type === "chat_control_ready") resolveChatControl(packet.url)
      }
    })
    child.stderr.on("data", chunk => { stderr += String(chunk) })
    child.once("exit", () => { exited = true })
    const call = (op, args = {}) => {
      const id = "root-" + (++sequence)
      return new Promise((done, reject) => {
        pending.set(id, { resolve: done, reject })
        const command = { id, op, args }
        if (listening) {
          result(listening, command)
          listening = undefined
        } else queued.push(command)
      })
    }
    const chatModelHttp = async (request, capability = hostGrant) => {
      let timer
      let url
      try {
        url = await Promise.race([chatControlReady, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("Chat did not publish model control readiness")), 10000)
        })])
      } finally { clearTimeout(timer) }
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/models$/)
      const body = JSON.stringify({ request })
      assert.equal(body.includes(hostGrant), false,
        "Host grant must be carried exclusively in the HTTP header")
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-hh-chat-host": capability },
        body, signal: AbortSignal.timeout(10000),
      })
      const packet = await response.json()
      assert.deepEqual(Object.keys(packet).sort(), ["error", "value"],
        "Chat model HTTP must return a Result envelope")
      if (packet.error !== null) assert.ok(original(packet.error),
        "Chat model HTTP errors must preserve the six-field schema")
      return { status: response.status, packet }
    }
    const chatModel = async request => {
      const { status, packet } = await chatModelHttp(request)
      if (packet.error !== null) throw packet.error
      assert.equal(status, 200)
      return packet.value
    }
    const chatRequest = async request => {
      const control = await chatControlReady
      const reply = await fetch(control.replace(/\/v1\/models$/, "/v1/chat/requests"), {
        method: "POST", headers: {
          "Content-Type": "application/json", "x-hh-chat-host": hostGrant,
        }, body: JSON.stringify({ request }), signal: AbortSignal.timeout(10000),
      })
      const packet = await reply.json()
      if (packet.error !== null) throw packet.error
      assert.equal(reply.status, 200)
      return packet.value
    }
    const bootstrap = { initialConversationId: cid }
    await fn({ call, bootstrap, root, localRepository, workspaceRoot, databaseRoot,
      requests, events, reverseHooks, cid, chatModel, chatModelHttp, chatRequest, publishStream,
      presentationUrl: `http://127.0.0.1:${port}/index.html` })
    await call("workspace.close")
    let timer
    try {
      await Promise.race([new Promise(done => child.once("close", done)),
        new Promise((_, fail) => {
          timer = setTimeout(() => fail(Error("Workspace child did not exit")), 15000)
        })])
    } finally { if (timer) clearTimeout(timer) }
    assert.equal(child.exitCode, 0, stderr)
    assert.equal(exited, true)
    assert.equal(stderr, "")
    assert.equal(stdout.includes(hostGrant), false,
      "Chat must never print its Host capability")
    assert.equal(stderr.includes(hostGrant), false,
      "Chat must never report its Host capability in errors")
    assert.equal(JSON.stringify(requests).includes(hostGrant), false,
      "Host capability must not enter Root reverse RPCs")
    assert.equal(JSON.stringify(events).includes(hostGrant), false,
      "Host capability must not enter Root presentation events")
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(done => child.once("exit", done))
      child.kill("SIGKILL")
      await exited
    }
    child?.stdout?.destroy()
    child?.stderr?.destroy()
    if (listening) { result(listening, null); listening = undefined }
    streamSubscriber?.end()
    if (server) {
      server.closeAllConnections()
      server.close()
      server.unref()
    }
    await rm(root, { recursive: true, force: true })
  }
}

test("independent Workspace HTTP service owns repository, permissions, models and fonts", {
  skip: !nativePath && "Installed native executable is unavailable",
  timeout: 45000,
}, async () => {
  await fixture(async ({ call, bootstrap, root, cid, localRepository, workspaceRoot, databaseRoot,
    requests, events, chatModel, chatModelHttp, chatRequest }) => {
    for (const injected of ["root", "databaseRoot", "catalogDbPath",
      "workspaceRoot", "runtimePath", "nativeExecutable", "initialRepositoryPath",
      "protocolPath", "protocols"])
      await assert.rejects(call("workspace.bootstrap", { ...bootstrap,
        [injected]: injected === "protocols" ? {} : join(databaseRoot, "attacker") }),
      issue => issue?.operation === "workspace_bootstrap",
      "Root may not inject Chat-local bootstrap field " + injected)
    const ready = await call("workspace.bootstrap", bootstrap)
    assert.equal(ready.dbPath, join(workspaceRoot, "workspace.sqlite"))
    assert.equal(ready.links.length, 1)
    assert.equal(ready.links[0].repositoryPath, localRepository)
    assert.deepEqual(ready.conversations, [
      { id: "c1", title: "Test", repositoryPath: localRepository },
    ], "Chat joins flat Root titles with local repository links before UI bootstrap")
    assert.deepEqual(await chatRequest({ method: "panel_context", conversationId: cid }),
      { repositoryPath: localRepository }, "Desktop Host reads Chat's repository directly")
    const directExplorer = await chatRequest({ method: "list_directory",
      conversationId: cid, path: localRepository })
    assert.ok(directExplorer.some(row => row.name === "hello.txt" && row.type === "file"),
      "Desktop Host lists Chat-local files without Root repository.list_directory RPC")
    await assert.rejects(chatRequest({ method: "list_directory",
      conversationId: cid, path: databaseRoot }), issue =>
      original(issue) && issue.operation === "repository.list_directory",
    "Direct File Explorer must preserve Chat's repository-containment check")
    await assert.rejects(chatRequest({ method: "terminal_finish_early",
      conversationId: cid, sendId: "missing", toolCallId: "call-1",
      terminalId: "term-" + "a".repeat(32) }), issue =>
      original(issue) && issue.operation === "terminal_finish_early",
    "Chat must reject native terminal control without an active leased Send")
    assert.deepEqual(await call("navigation.snapshot", {}), ready.conversations,
      "Chat alone serves the navigation catalog after initial bootstrap")
    assert.equal(JSON.stringify(ready.conversations).includes(databaseRoot), false,
      "Chat never exposes Root's physical database location in navigation")
    assert.equal(typeof ready.model.activeModelId, "string")
    assert.ok(ready.model.staticModels.length > 0)
    const selectedModel = ready.model.staticModels[0]
    assert.equal(ready.accessOptions[0].id, "none")
    assert.equal(requests.filter(item => item.op === "root.model.invoke").length, 0,
      "Model catalog must be resolved in Chat Backend")
    assert.equal((await call("repository.snapshot")).length, 1)
    const explorer = await call("repository.list_directory", {
      conversationId: cid, path: localRepository,
    })
    assert.ok(explorer.some(entry => entry.name === "hello.txt"
      && entry.type === "file" && entry.path === join(localRepository, "hello.txt")),
    "Chat lists its own repository, not a matching Root-machine path")
    await assert.rejects(call("repository.list_directory", {
      conversationId: cid, path: root,
    }), issue => issue?.operation === "repository.list_directory",
    "Explorer must reject paths outside the Chat-owned repository")
    assert.equal((await call("repository.get", { id: "c1" })).repositoryPath,
      localRepository)
    const access = await call("repository.readAccess", {
      id: "c1", choices: ready.accessOptions,
    })
    assert.equal(access.id, "none")
    assert.equal(await call("permission.request", {
      request: { method: "get_access", conversationId: "c1" },
    }), "none")
    await call("permission.request", {
      request: { method: "set_permission", conversationId: "c1",
        field: "filesystem_mode", value: "workspace_rw_ask" },
    })
    assert.equal(await call("permission.request", {
      request: { method: "get_filesystem_mode", conversationId: "c1" },
    }), "workspace_rw_ask")
    await call("permission.request", {
      request: { method: "set_filesystem_mode", conversationId: "c1",
        mode: "workspace_rw_deny" },
    })
    await call("permission.request", {
      request: { method: "set_host_loopback", conversationId: "c1", enabled: true },
    })
    assert.equal(await call("permission.request", {
      request: { method: "get_host_loopback", conversationId: "c1" },
    }), true)
    await call("permission.request", {
      request: { method: "set_host_loopback", conversationId: "c1", enabled: false },
    })
    assert.deepEqual(await call("permission.request", {
      request: { method: "set_read_only_folders", conversationId: "c1", paths: [] },
    }), [])
    assert.deepEqual(await call("permission.request", {
      request: { method: "get_read_only_folders", conversationId: "c1" },
    }), [])
    await assert.rejects(call("permission.request", { request: {
      method: "set_access", conversationId: "c1", access: "invalid-selection",
    } }), issue => original(issue) && issue.operation === "set_access")
    await call("repository.setPermission", { id: "c1", field: "host_loopback",
      value: true, choices: ready.accessOptions })
    assert.equal(await call("repository.readHostLoopback", { id: "c1" }), true)
    await call("repository.setPermission", { id: "c1", field: "host_loopback",
      value: false, choices: ready.accessOptions })
    const lease = await call("repository.acquireAccess", {
      id: "c1", choice: ready.accessOptions[0], expectedHostLoopback: false,
    })
    assert.equal(lease.network_access, "none")
    assert.equal(lease.host_loopback, false)
    assert.match(lease.leaseId, /^[0-9a-f-]{36}$/)
    assert.equal(await call("repository.releaseAccess", { leaseId: lease.leaseId }), true)
    await assert.rejects(call("model.open", { owner: {
      id: "c1", directory: join(databaseRoot, "c1"),
    } }), issue => issue?.operation === "model.open",
    "Root must not inject model storage directory")
    const saved = await call("model.open", { owner: { id: "c1" } })
    assert.equal(typeof saved.model_id, "string")
    await call("model.save", {
      owner: { id: "c1" },
      selection: { model_id: selectedModel.model_id,
        ...(selectedModel.reasoning_efforts[0]
          ? { reasoning_effort: selectedModel.reasoning_efforts[0] } : {}) },
    })
    assert.deepEqual(await call("model.open", { owner: { id: "c1" } }), { model_id: selectedModel.model_id,
      ...(selectedModel.reasoning_efforts[0]
        ? { reasoning_effort: selectedModel.reasoning_efforts[0] } : {}) })
    const unauthorized = await chatModelHttp({ method: "models_refresh" }, "f".repeat(72))
    assert.equal(unauthorized.status, 403)
    assert.equal(unauthorized.packet.value, null)
    assert.equal(unauthorized.packet.error.operation, "host_authorize")
    const reserved = await chatModel({ method: "models_reserve",
      namespaces: [{ extensionId: "workspace-connector", prefixes: ["workspace-connector/"] }],
    })
    assert.equal(reserved.reserved, 1)
    const registered = await chatModel({ method: "models_register",
      extensionId: "workspace-connector", models: [extension],
    })
    assert.equal(registered.models, 1)
    assert.ok(events.some(item => item.event === "model_catalog"
      && item.payload.models.some(model => model.model_id === extension.model_id)))
    assert.ok(events.some(item => item.event === "model_catalog"
      && item.payload.extensionModels.some(item => item.model.model_id === extension.model_id)))
    const unregistered = await chatModel({ method: "models_unregister",
      extensionId: "workspace-connector",
    })
    assert.equal(unregistered.removed, true)
    assert.ok(events.some(item => item.event === "model_catalog"
      && !item.payload.models.some(model => model.model_id === extension.model_id)))
    await new Promise(done => setImmediate(done))
    assert.ok(events.some(item => item.event === "model_catalog"
      && Array.isArray(item.payload.models)), "Workspace must emit actual model catalog snapshots")
    await assert.rejects(call("model.validate", {
      owner: { id: "c1" },
      selection: { model_id: "not-registered", reasoning_effort: "medium" },
    }), issue => original(issue) && issue.operation === "model_active")
    const fonts = await call("fonts.http", { method: "GET", endpoint: "fonts",
      url: "http://127.0.0.1:12345/" + "a".repeat(48) + "/fonts" })
    assert.equal(fonts.status, 200)
    assert.deepEqual(JSON.parse(Buffer.from(fonts.bodyBase64, "base64").toString()).value, [])
    const file = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.from("test font")])
    const upload = await call("fonts.http", { method: "POST", endpoint: "font-upload",
      url: "http://127.0.0.1:12345/" + "a".repeat(48) + "/font-upload?name=test.ttf",
      bodyBase64: file.toString("base64") })
    assert.equal(upload.status, 200)
    const savedFont = JSON.parse(Buffer.from(upload.bodyBase64, "base64").toString()).value
    assert.match(savedFont.id, /^[0-9a-f]{64}$/)
    const download = await call("fonts.http", { method: "GET", endpoint: "font/" + savedFont.id,
      url: "http://127.0.0.1:12345/" + "a".repeat(48) + "/font/" + savedFont.id })
    assert.deepEqual(Buffer.from(download.bodyBase64, "base64"), file)
    const removed = await call("fonts.http", { method: "DELETE", endpoint: "font/" + savedFont.id,
      url: "http://127.0.0.1:12345/" + "a".repeat(48) + "/font/" + savedFont.id })
    assert.equal(removed.status, 200)
    assert.ok(requests.some(item => item.op === "root.request" && item.args.method === "bootstrap"))
    assert.equal(existsSync(join(workspaceRoot, "tmp/fonts/manifest.json")), true,
      "Chat owns uploaded font metadata under its own Workspace root")
    assert.equal(existsSync(join(databaseRoot, "tmp/fonts")), false,
      "Chat must never write font assets under the Root database tree")
  })
})

const splitExecutable = resolve(repository, "executable/homegrowth_harness.exe")
const splitAvailable = process.platform === "win32" && spawnSync(splitExecutable, ["--help"], {
  timeout: 5000, encoding: "utf8", windowsHide: true,
}).stdout?.includes("session_tool_executor_v2")

test("Chat Backend prepares each Send and releases its native lease after Root completion", {
  skip: !splitAvailable && "Build the native multi-call image with session_tool_executor_v2",
  timeout: 45000,
}, async () => {
  await fixture(async ({ call, bootstrap, root, workspaceRoot, databaseRoot,
    localRepository, reverseHooks, requests, events, chatModel, chatRequest, cid,
    publishStream }) => {
    const boot = await call("workspace.bootstrap", bootstrap)
    await assert.rejects(call("executor.start", {
      root, runtimeConfigPath: join(databaseRoot, "foreign-runtime.toml"),
      nativeExecutable: splitExecutable,
    }), issue => issue?.operation === "executor.start",
    "Root must not inject Chat-local native executable or runtime paths")
    await assert.rejects(call("executor.start", {}), issue =>
      issue?.operation === "executor.start" && issue.message.includes("already started"),
    "Chat must start its native executor while completing bootstrap")
    assert.equal(existsSync(join(databaseRoot, cid)), false,
      "Root flat conversation folder is never needed by the Chat executor")
    const emptyMcp = await call("mcp.list")
    assert.deepEqual(emptyMcp.servers, [],
      "MCP catalog must come from Chat's local config, not Root's MCP manager")
    const mcpCreated = await call("mcp.create", { server: {
      name: "Local Chat MCP", description: "Chat-only fixture", authentication: "none",
      protocolVersion: "2025-11-25",
      connection: { kind: "server_url", url: "http://127.0.0.1:1/mcp" },
    } })
    assert.equal(mcpCreated.servers.length, 1)
    assert.equal(mcpCreated.servers[0].connected, false)
    assert.match(await readFile(join(root, "configs/mcp.toml"), "utf8"),
      /Local Chat MCP/, "MCP config must be written by Chat on the Chat machine")
    assert.ok(events.some(item => item.event === "mcp_catalog"
      && Array.isArray(item.payload.servers) && item.payload.servers.length === 1),
    "Chat MCP catalog revisions must be emitted to the Root transport")
    await assert.rejects(call("mcp.connect", {
      mcpId: "unknown-mcp-server", connected: true,
    }), issue => original(issue), "MCP connection authority must remain within Chat")
    // Persisted mode is owned by Chat and resolved from the lease held by the
    // running Send; Root must never receive the underlying mode or policy.
    await call("permission.request", { request: {
      method: "set_filesystem_mode", conversationId: cid, mode: "workspace_rw_auto",
    } })
    assert.equal((await chatModel({ method: "models_reserve",
      namespaces: [{ extensionId: "workspace-connector", prefixes: ["workspace-connector/"] }],
    })).reserved, 1)
    assert.equal((await chatModel({ method: "models_register",
      extensionId: "workspace-connector", models: [extension],
    })).models, 1)
    let admitted
    reverseHooks.send = input => {
      const { request } = input
      assert.equal(request.method, "send")
      assert.equal(request.input.conversationId, cid)
      assert.equal(request.input.id, "s1")
      assert.deepEqual(Object.keys(input).sort(), ["model", "request"],
        "Chat must not send its local tool IPC address or sandbox policy to Root")
      admitted = input
      return { accepted: true, sendId: "s1" }
    }
    try {
    const selected = boot.model.staticModels.find(item =>
      item.model_id === boot.model.activeModelId)
    assert.ok(selected)
    const request = { method: "send", input: { type: "send",
      conversationId: cid, id: "s1", text: "native executor route",
      items: { model_id: boot.model.activeModelId,
        ...(selected.reasoning_efforts[0]
          ? { reasoning_effort: selected.reasoning_efforts[0] } : {}) },
    } }
    const admission = await chatRequest(request)
    assert.deepEqual(admission, { accepted: true, sendId: "s1" })
    await assert.rejects(chatModel({ method: "models_unregister",
      extensionId: "workspace-connector",
    }), issue => original(issue) && issue.operation === "models_unregister",
    "Chat must reject Host model unregister while its native Send lease is active")
    assert.equal(admitted.model.provider, "openai")
    assert.equal(Object.hasOwn(admitted.model, "policy"), false)
    assert.equal(Object.hasOwn(admitted.model.staticConfig.protocol, "registry_path"), false,
      "Chat must not send its local protocol registry path to a remote Root")
    assert.equal(Object.hasOwn(admitted.model.staticConfig.runtime, "runtime_path"), false,
      "Chat must not send its local native runtime policy path to a remote Root")
    assert.ok(admitted.model.staticConfig.model.id,
      "Model identity and all remaining native static configuration must remain present")
    assert.ok(admitted.model.staticConfig.model.url)
    assert.ok(admitted.model.staticConfig.protocol.include_thinking_in_history !== undefined)
    assert.ok(admitted.model.staticConfig.context.limit_tokens > 0)
    assert.ok(admitted.model.staticConfig.context.compact_threshold_tokens >= 0)
    assert.ok(Array.isArray(admitted.model.staticConfig.tools.definitions))
    assert.deepEqual(await call("permission.workspace_decision", {
      conversationId: cid, sendId: "s1", path: localRepository,
    }), { action: "grant", path: localRepository })
    assert.deepEqual(await call("permission.workspace_decision", {
      conversationId: cid, sendId: "s1", path: "relative/path",
    }), { action: "deny" })
    const finishPlan = { operation: "terminal_command", action: "finish_early",
      terminalId: "term-" + "a".repeat(32) }
    await assert.rejects(call("executor.terminal_command", {
      conversationId: cid, sendId: "another-send", plan: finishPlan,
    }), issue => issue?.operation === "executor.terminal_command",
    "Chat must reject control of a Send not admitted by Root")
    await assert.rejects(call("executor.terminal_command", {
      conversationId: cid, sendId: "s1", plan: finishPlan,
      conversation_db_path: join(databaseRoot, cid),
    }), issue => issue?.operation === "executor.terminal_command",
    "Root cannot inject a Chat terminal log or Conversation DB path")
    await assert.rejects(call("executor.terminal_command", {
      conversationId: cid, sendId: "s1",
      plan: { ...finishPlan, message: "漢".repeat(6000) },
    }), issue => issue?.operation === "executor.terminal_command",
    "Native terminal control message limit is UTF-8 bytes, not JavaScript characters")
    const terminalCall = { id: "chat-local-terminal", type: "function", function: {
      name: "TerminalRun", arguments: JSON.stringify({
        commands: ["echo HH_CHAT_LOCAL_TERMINAL_TEST"], pty: false, sandbox: true, shell: "cmd",
      }),
    } }
    const nativeResult = await call("executor.tool_dispatch", {
      conversationId: cid, sendId: "s1", turnId: "1", toolIndex: "0",
      toolCallId: terminalCall.id, packet: { version: 1, id: "tool.reply.135.1",
        operation: "execute", lane: "ordinary", call: terminalCall,
        turn_id: "1", tool_index: "0" },
    })
    assert.equal(nativeResult.operation, "executed", JSON.stringify(nativeResult.error))
    assert.equal(nativeResult.error, null)
    assert.equal(nativeResult.value.result_message.tool_call_id, terminalCall.id)
    const nativeContent = JSON.parse(nativeResult.value.result_message.content)
    assert.ok(Array.isArray(nativeContent.results)
      && nativeContent.results.length === 1 && nativeContent.results[0]?.ok === true,
    "Native TerminalRun returned a tool-level failure: " + JSON.stringify(nativeContent))
    const terminalValue = nativeContent.results[0].value
    assert.equal(terminalValue.started, 1, "Native TerminalRun must start exactly one command")
    assert.equal(terminalValue.failed, 0, "Native TerminalRun must not report a failed command")
    assert.equal(terminalValue.commands.length, 1)
    const localLogs = join(workspaceRoot, cid, "terminal_logs")
    const command = terminalValue.commands[0]
    assert.equal(typeof command.terminalId, "string")
    assert.equal(typeof command.logPath, "string")
    assert.equal(resolve(command.logPath).toLowerCase(),
      resolve(join(localLogs, command.terminalId, "terminal.log")).toLowerCase(),
      "Native command.logPath must remain inside the Chat-owned conversation folder")
    assert.match(await readFile(command.logPath, "utf8"), /HH_CHAT_LOCAL_TERMINAL_TEST/)
    const terminals = await readdir(localLogs, { withFileTypes: true })
    assert.ok(terminals.some(item => item.isDirectory()),
      "Native TerminalRegistry must create its logs in Chat storage")
    const commandLogs = await Promise.all(terminals.filter(item => item.isDirectory())
      .map(async item => readFile(join(localLogs, item.name, "terminal.log"), "utf8")))
    assert.ok(commandLogs.some(body => body.includes("HH_CHAT_LOCAL_TERMINAL_TEST")),
      "The actual native terminal command must be logged under Chat storage")
    assert.equal(existsSync(join(databaseRoot, cid)), false,
      "TerminalRun must not create a Root conversation folder: " +
        JSON.stringify(existsSync(join(databaseRoot, cid))
          ? await readdir(join(databaseRoot, cid)) : []))
    const stopped = await call("executor.terminal_command", {
      conversationId: cid, plan: { operation: "terminal_shutdown" },
    })
    assert.deepEqual(stopped, { stopped: true },
      "Chat must receive original native terminal shutdown confirmation")
    assert.deepEqual(events.filter(item => item.event === "workspace_error"), [],
      "Original native terminal delta must reach Chat presentation without a failed local lane")
    assert.equal(existsSync(join(databaseRoot, cid)), false,
      "Chat-owned terminal shutdown must not touch Root's physical conversation folder")

    const file = join(workspaceRoot, cid, "repo.json")
    const competing = createNativeFileLockClient({ executable: splitExecutable, args: ["--", "file_lock"] })
      await assert.rejects(competing.open(file), cause => isFileLockContention(cause))
      assert.equal((await call("repository.readAccess", { id: cid, choices: boot.accessOptions })).id, "none")
      assert.equal(await call("repository.readFilesystemMode", { id: cid }), "workspace_rw_auto")
      assert.equal(await call("repository.readHostLoopback", { id: cid }), false)
      assert.deepEqual(await call("repository.readReadOnlyFolders", { id: cid }), [])
      const permissionWrite = call("permission.request", { request: {
        method: "set_host_loopback", conversationId: cid, enabled: true,
      } })
      let committed = false
      void permissionWrite.then(() => { committed = true }).catch(() => {})
      await new Promise(done => setTimeout(done, 100))
      assert.equal(committed, false, "Permission commit must wait for this Send's native lease")
      publishStream({ kind: "send_finished", conversationId: cid,
        sendId: "other-send", status: "completed" })
      await new Promise(done => setTimeout(done, 100))
      assert.equal(committed, false,
        "A completion marker for another Send cannot release this native lease")
      publishStream({ kind: "send_finished", conversationId: cid, sendId: "s1",
        status: "completed" })
      await permissionWrite
      assert.deepEqual(await chatModel({ method: "models_unregister",
        extensionId: "workspace-connector",
      }), { removed: true }, "Host may unregister after the native Send completion barrier")
      assert.equal(await call("permission.request", { request: {
        method: "get_host_loopback", conversationId: cid,
      } }), true)
      const unlocked = await competing.open(file)
      await unlocked.close()

      // Root can finish before the HTTP admission acknowledgement reaches Chat.
      // The completion is buffered until that matching Send is admitted.
      reverseHooks.send = input => {
        assert.equal(input.request.input.id, "s2")
        publishStream({ kind: "send_finished", conversationId: cid,
          sendId: "s2", status: "failed" })
        return { accepted: true, sendId: "s2" }
      }
      const secondRequest = { ...request, input: { ...request.input, id: "s2" } }
      assert.deepEqual(await chatRequest(secondRequest),
        { accepted: true, sendId: "s2" })
      await call("permission.request", { request: {
        method: "set_host_loopback", conversationId: cid, enabled: false,
      } })
      await assert.rejects(call("permission.workspace_decision", {
        conversationId: cid, sendId: "s2", path: localRepository,
      }), issue => issue?.operation === "permission.workspace_decision")

      // An HTTP failure after Root has accepted a Send is ambiguous. Root's
      // terminal SSE marker remains the only release proof in this case.
      reverseHooks.send = input => {
        assert.equal(input.request.input.id, "s3")
        publishStream({ kind: "send_finished", conversationId: cid,
          sendId: "s3", status: "completed" })
        throw Error("Lost admission HTTP response after Root completion")
      }
      const thirdRequest = { ...request, input: { ...request.input, id: "s3" } }
      await assert.rejects(chatRequest(thirdRequest),
        issue => original(issue))
      await call("permission.request", { request: {
        method: "set_host_loopback", conversationId: cid, enabled: true,
      } })
      await assert.rejects(call("permission.workspace_decision", {
        conversationId: cid, sendId: "s3", path: localRepository,
      }), issue => issue?.operation === "permission.workspace_decision")
    } finally {
      publishStream({ kind: "send_finished", conversationId: cid, sendId: "s1",
        status: "completed" })
      await call("executor.close")
    }
    assert.equal(requests.filter(item => item.op === "session.send.http").length, 3)
    assert.equal(requests.filter(item => item.op === "root.session.send").length, 0)
    assert.equal(requests.filter(item => item.op === "root.session.wait").length, 0)
    await assert.rejects(call("permission.workspace_decision", {
      conversationId: cid, sendId: "s1", path: localRepository,
    }), cause => cause?.operation === "permission.workspace_decision",
    "Completed Send can no longer ask Chat to grant filesystem access")
  }, "chat_log_" + randomUUID().replaceAll("-", ""), splitExecutable)
})
