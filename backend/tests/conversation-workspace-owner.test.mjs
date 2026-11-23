import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "smol-toml"

const root = fileURLToPath(new URL("../..", import.meta.url))
const workspaceService = resolve(root, "plugins/chat-workspace/dist/backend/workspace_service.mjs")
const native = parse(readFileSync(resolve(root, "configs/runtimev2.toml"), "utf8"))
  .runtime?.session_runtime_executable?.path
const installed = process.platform === "win32" && typeof native === "string"
  && existsSync(native) && existsSync(workspaceService)
  && existsSync(resolve(root, "plugins/chat-workspace/dist/desktop/index.html"))

test("physical source boundary: Root cannot issue repository link/unlink; Chat owns ordering", () => {
  const host = readFileSync(resolve(root, "backend/src/backend/host.public.ts"), "utf8")
  const service = readFileSync(resolve(root, "plugins/chat-workspace/scripts/workspace-backend-service.mjs"), "utf8")
  assert.doesNotMatch(host, /workspaceStore\.(?:link|unlink|stageUnlink)\s*\(/)
  assert.match(host, /adapters!\.createWorkspaceConversation/)
  assert.match(host, /adapters!\.deleteWorkspaceConversation/)
  assert.match(service, /callRoot\("root\.conversation\.create"/)
  assert.match(service, /callRoot\("root\.conversation\.delete"/)
  const deleted = service.indexOf('callRoot("root.conversation.delete"')
  const unlink = service.indexOf("await workspace.unlink(id)", deleted)
  assert.ok(deleted >= 0 && unlink > deleted, "Chat must unlink after Root receipt")
})

test("Root owns flat identities; Chat selects, links and deletes only after Root receipt", {
  skip: !installed && "Built Windows runtime, Chat service and renderer assets required",
  timeout: 55000,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "hh-conversation-owner-"))
  const databaseRoot = join(temp, "root")
  const workspaceRoot = databaseRoot + "-workspace"
  const repositoryPath = join(temp, "repo")
  let rootProcess, chatProcess
  let timeout
  try {
    await Promise.all([mkdir(databaseRoot), mkdir(workspaceRoot), mkdir(repositoryPath)])
    const flatDb = new DatabaseSync(join(databaseRoot, "catalog.sqlite"))
    try {
      flatDb.exec(`PRAGMA journal_mode=DELETE;
        CREATE TABLE conversations(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, database_file TEXT NOT NULL);
        CREATE TABLE legacy_migration_receipts(id TEXT PRIMARY KEY NOT NULL, source_path TEXT NOT NULL);`)
    } finally { flatDb.close() }
    const workspaceDb = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"))
    try {
      workspaceDb.exec(`PRAGMA journal_mode=DELETE;
        CREATE TABLE repository_links(conversation_id TEXT PRIMARY KEY NOT NULL,
          repository_path TEXT NOT NULL, repository_file TEXT NOT NULL,
          model_directory TEXT NOT NULL, chat_vendor_extension_id TEXT);`)
    } finally { workspaceDb.close() }
    const env = { ...process.env, HH_WORKSPACE_HOST_STDIN: "1", HH_DESKTOP_ROOT: root,
      HH_DESKTOP_WORKSPACE: repositoryPath, HH_DESKTOP_CONVERSATION: "new",
      HH_DESKTOP_DATABASE_ROOT: databaseRoot,
      HH_DESKTOP_RUNTIME: resolve(root, "configs/runtimev2.toml"),
      HH_DESKTOP_MCP_CONFIG: resolve(root, "configs/mcp.toml"),
      HH_CHAT_APP_ROOT: root,
      HH_CHAT_WORKSPACE_ROOT: workspaceRoot,
      HH_CHAT_INITIAL_REPOSITORY: repositoryPath }
    for (const key of ["ELECTRON_RUN_AS_NODE", "HH_CHAT_GATEWAY_OWNER_TOKEN",
      "HH_CHAT_REMOTE_LAN_IP", "HH_CHAT_REMOTE_PORT"]) delete env[key]
    rootProcess = spawn(process.execPath, [resolve(root, "backend/scripts/start.mjs")], {
      cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    })
    let rootError = "", chatError = ""
    rootProcess.stderr.on("data", chunk => { rootError = (rootError + String(chunk)).slice(-16000) })
    const ready = new Promise((done, fail) => {
      let stdout = ""
      rootProcess.once("error", fail)
      rootProcess.once("exit", (code, signal) =>
        fail(Error(`Root exited early: ${code}/${signal} ${rootError}`)))
      rootProcess.stdout.on("data", chunk => {
        stdout += String(chunk)
        for (;;) {
          const split = stdout.indexOf("\n")
          if (split < 0) break
          const line = stdout.slice(0, split)
          stdout = stdout.slice(split + 1)
          try {
            const event = JSON.parse(line)
            if (event.type === "root_ready") {
              const url = new URL(event.url)
              assert.equal(url.hostname, "127.0.0.1")
              assert.ok(!chatProcess)
              chatProcess = spawn(process.execPath, [workspaceService,
                "--root-url", new URL("/v1/workspace", url).href], {
                cwd: root, env: { ...env, ELECTRON_RUN_AS_NODE: "1",
                  HH_CHAT_HOST_GRANT: "a".repeat(72) },
                windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
              })
              chatProcess.stderr.on("data", chunk => { chatError = (chatError + String(chunk)).slice(-16000) })
              chatProcess.once("error", fail)
              chatProcess.once("exit", (code, signal) =>
                fail(Error(`Chat exited early: ${code}/${signal} ${chatError}; Root: ${rootError}`)))
            } else if (event.type === "workspace_ready") done(event.url)
            else fail(Error("Invalid Root readiness frame"))
          } catch (cause) { fail(cause) }
        }
      })
    })
    const url = await Promise.race([ready, new Promise((_, fail) => {
      timeout = setTimeout(() => fail(Error(`Startup timeout: ${rootError} ${chatError}`)), 35000)
    })])
    clearTimeout(timeout)
    timeout = undefined
    const api = new URL("./api", url)
    const request = async input => {
      const response = await fetch(api, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: input }), signal: AbortSignal.timeout(10000) })
      assert.equal(response.status, 200)
      return response.json()
    }
    const indices = conversationId => {
      const flat = new DatabaseSync(join(databaseRoot, "catalog.sqlite"), { readOnly: true })
      const linked = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"), { readOnly: true })
      try {
        return {
          flat: !!flat.prepare("SELECT id FROM conversations WHERE id=?").get(conversationId),
          linked: !!linked.prepare("SELECT conversation_id FROM repository_links WHERE conversation_id=?")
            .get(conversationId),
        }
      } finally { flat.close(); linked.close() }
    }
    const initial = await request({ method: "bootstrap" })
    assert.equal(initial.error, null)
    assert.equal(initial.value.conversations.length, 1)
    assert.deepEqual(indices(initial.value.selectedId), { flat: true, linked: true })
    const added = await request({ method: "create", repositoryPath })
    assert.equal(added.error, null)
    const id = added.value.id
    assert.deepEqual(indices(id), { flat: true, linked: true })
    const original = join(databaseRoot, id), held = original + "-held"
    await rename(original, held)
    try {
      const denied = await request({ method: "delete_conversation", conversationId: id })
      assert.equal(denied.value, null)
      assert.equal(denied.error.operation, "delete_conversation")
      assert.deepEqual(indices(id), { flat: true, linked: true },
        "Root denial must not remove Chat Workspace metadata")
    } finally { await rename(held, original) }
    const deleted = await request({ method: "delete_conversation", conversationId: id })
    assert.equal(deleted.error, null)
    assert.equal(deleted.value.deletedId, id)
    assert.deepEqual(indices(id), { flat: false, linked: false },
      "Chat may remove its link only after Root confirms flat deletion")
    assert.deepEqual(indices(initial.value.selectedId), { flat: true, linked: true })
  } finally {
    if (timeout) clearTimeout(timeout)
    if (rootProcess && rootProcess.exitCode === null && rootProcess.signalCode === null) {
      rootProcess.stdin.end()
      const exited = await Promise.race([
        new Promise(done => rootProcess.once("exit", () => done(true))),
        new Promise(done => setTimeout(() => done(false), 12000)),
      ])
      if (!exited) rootProcess.kill()
    }
    if (chatProcess && chatProcess.exitCode === null && chatProcess.signalCode === null) {
      const exited = new Promise(done => chatProcess.once("exit", () => done(true)))
      chatProcess.kill()
      await Promise.race([exited, delay(5000).then(() => false)])
    }
    // Windows may briefly retain a SQLite journal after child process exit.
    // Retrying only cleanup never changes any live conversation assertion.
    for (let attempt = 0; attempt < 8; attempt++) {
      try { await rm(temp, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break }
      catch (cause) {
        if (attempt === 7 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(cause?.code)) throw cause
        await delay(250)
      }
    }
  }
})
