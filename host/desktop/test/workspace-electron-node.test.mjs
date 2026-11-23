import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const electron = require("electron")
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const backend = resolve(root, "backend/dist/main.mjs")
const workspaceService = resolve(root, "plugins/chat-workspace/dist/backend/workspace_service.mjs")

test("Electron Desktop connects to independent backend services; only Host extensions use Job Owner", () => {
  const launcher = readFileSync(resolve(root,
    "host/desktop/src/desktop_host.workspace_runtime.support_public.ts"), "utf8")
  const host = readFileSync(resolve(root,
    "host/desktop/src/desktop_host.public.ts"), "utf8")
  const descriptor = readFileSync(resolve(root, "plugins/chat-workspace/src/plugin.public.ts"), "utf8")
  assert.doesNotMatch(launcher, /spawn\(|node:child_process|--parent-pid/)
  assert.match(launcher, /const modelCommand = request\.method\.startsWith\("models_"\)/)
  assert.match(launcher, /modelCommand \? chatControlUrl : getChatUrl\(\)/)
  assert.match(launcher, /"x-hh-chat-host": modelRegistrationGrant/)
  assert.match(launcher, /"\/v1\/workspace", backend/)
  const rootHost = readFileSync(resolve(root, "backend/src/backend/host.public.ts"), "utf8")
  assert.doesNotMatch(rootHost, /request\.method === "models_(?:register|reserve|unregister|refresh)"/)
  assert.match(host, /await launchWorkspace\(\)/)
  assert.match(host, /process\.env\.HH_CLI_JOB_BOUND !== "1"/)
  assert.match(host, /spawn\(desktopJobOwner\(root\),/)
  assert.doesNotMatch(launcher, /HH_DESKTOP_BUN|spawn\(["']bun["']/)
  assert.match(descriptor, /runtimeEntry: "backend\/dist\/main\.mjs"/)
  const manifest = JSON.parse(readFileSync(resolve(root, "plugins/chat-workspace/plugin.json"), "utf8"))
  const schema = manifest.apis.find(api => api.id === 2)?.output?.properties?.runtimeEntry
  assert.equal(schema?.const, "backend/dist/main.mjs", "Plugin Loader schema must agree with the canonical Root entry")
  assert.match(launcher, /"backend\/dist\/main\.mjs"/)
})

test("Chat Workspace runs under Electron Node without Bun and serves real Desktop bootstrap", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hh-electron-workspace-"))
  const workspace = join(temporary, "workspace")
  const databaseRoot = join(temporary, "database")
  const workspaceDbRoot = `${databaseRoot}-workspace`
  await Promise.all([mkdir(workspace), mkdir(databaseRoot), mkdir(workspaceDbRoot)])
  // A fresh installation is explicitly migrated to two separate SQLite
  // indices. Never bypass the production requireSplitStorageReady gate.
  const catalog = new DatabaseSync(join(databaseRoot, "catalog.sqlite"))
  try {
    catalog.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, database_file TEXT NOT NULL);
      CREATE TABLE legacy_migration_receipts (id TEXT PRIMARY KEY NOT NULL, source_path TEXT NOT NULL);`)
  } finally { catalog.close() }
  const links = new DatabaseSync(join(workspaceDbRoot, "workspace.sqlite"))
  try {
    links.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE repository_links (conversation_id TEXT PRIMARY KEY NOT NULL,
        repository_path TEXT NOT NULL, repository_file TEXT NOT NULL,
        model_directory TEXT NOT NULL, chat_vendor_extension_id TEXT);`)
  } finally { links.close() }
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", HH_WORKSPACE_HOST_STDIN: "1",
    HH_DESKTOP_ROOT: root,
    HH_CHAT_HOST_GRANT: "a".repeat(72),
    HH_DESKTOP_WORKSPACE: workspace,
    HH_DESKTOP_CONVERSATION: "new",
    HH_DESKTOP_RUNTIME: resolve(root, "configs/runtimev2.toml"),
    HH_DESKTOP_DATABASE_ROOT: databaseRoot,
    HH_DESKTOP_MCP_CONFIG: resolve(root, "configs/mcp.toml"),
    // The independent Chat process derives its repository and DB paths from
    // local configuration, never from Root's bootstrap metadata.
    HH_CHAT_APP_ROOT: root,
    HH_CHAT_WORKSPACE_ROOT: workspaceDbRoot,
    HH_CHAT_INITIAL_REPOSITORY: workspace,
    HH_CHAT_INITIAL_CONVERSATION_ID: "new" }
  delete env.HH_DESKTOP_BUN
  const jobOwner = resolve(root, "Debug/job_owner.exe")
  const child = spawn(jobOwner, ["--parent-pid", String(process.pid), "--", electron, backend],
    { cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  let chatStderr = ""
  let chatChild
  let startupTimer
  child.stderr.on("data", bytes => { stderr = (stderr + String(bytes)).slice(-25000) })
  try {
    const ready = new Promise((resolveReady, reject) => {
      let pending = ""
      let rootReady = false
      child.once("error", reject)
      child.once("exit", (code, signal) =>
        reject(Error(`Root Backend exited before ready: ${code}, ${signal}: ${stderr}; Chat: ${chatStderr}`)))
      child.stdout.on("data", bytes => {
        pending += String(bytes)
        for (;;) {
          const newline = pending.indexOf("\n")
          if (newline < 0) break
          const frame = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          try {
            const value = JSON.parse(frame)
            if (typeof value.url !== "string") throw Error("Root emitted invalid readiness URL")
            if (value.type === "root_ready") {
              if (rootReady) throw Error("Duplicate root_ready frame")
              rootReady = true
              const workspaceUrl = new URL("/v1/workspace", value.url)
              chatChild = spawn(jobOwner,
                ["--parent-pid", String(process.pid), "--", electron,
                  workspaceService, "--root-url", workspaceUrl.href],
                { cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
              chatChild.stderr.on("data", bytes => {
                chatStderr = (chatStderr + String(bytes)).slice(-25000)
              })
              chatChild.stdout.resume()
              chatChild.once("error", reject)
              chatChild.once("exit", (code, signal) =>
                reject(Error(`Chat service exited before ready: ${code}, ${signal}: ${chatStderr}; Root: ${stderr}`)))
              continue
            }
            if (value.type !== "workspace_ready" || !rootReady)
              throw Error("Invalid two-phase Electron Workspace readiness")
            resolveReady(value.url)
          } catch (cause) { reject(cause); break }
        }
      })
    })
    const url = await Promise.race([
      ready,
      new Promise((_, reject) => { startupTimer = setTimeout(() =>
        reject(Error(`Electron Node Workspace startup timed out: Root: ${stderr}; Chat: ${chatStderr}`)), 30000) }),
    ])
    assert.equal(new URL(url).hostname, "127.0.0.1")
    const page = await fetch(url)
    assert.equal(page.status, 200)
    const response = await fetch(new URL("./api", url), { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "bootstrap" } }) })
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.error, null, JSON.stringify(data.error))
    assert.equal(typeof data.value.selectedId, "string")
    // A focus refresh must reach the same live API listener as bootstrap.
    // The pending-approval snapshot is a pure in-memory request, not a
    // filesystem permission probe.
    for (const method of ["workspace_access_pending", "extension_deploy_pending", "terminal_unsandboxed_pending"]) {
      const approval = await fetch(new URL("./api", url), { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method } }) })
      assert.equal(approval.status, 200)
      const packet = await approval.json()
      assert.equal(packet.error, null, JSON.stringify(packet.error))
      assert.deepEqual(packet.value, [])
    }
    // Open exercises the real Conversation Store worker and node:sqlite, not
    // just the HTTP bootstrap which can succeed before SQLite is contacted.
    const opened = await fetch(new URL("./api", url), { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "open",
        conversationId: data.value.selectedId, viewId: "electron-node-smoke" } }) })
    assert.equal(opened.status, 200)
    const history = await opened.json()
    assert.equal(history.error, null, JSON.stringify(history.error))
    console.log("Electron Node Chat Workspace + SQLite worker PASS")
  } finally {
    if (startupTimer) clearTimeout(startupTimer)
    child.stdin?.end()
    const graceful = await new Promise(done => {
      if (child.exitCode !== null || child.signalCode !== null) return done(true)
      // Root closes the independent Chat service and its outstanding long-poll
      // before closing the HTTP listener; this is no longer one local worker.
      const timeout = setTimeout(() => done(false), 35000)
      child.once("exit", () => { clearTimeout(timeout); done(true) })
    })
    if (!graceful) child.kill()
    if (chatChild?.exitCode === null && chatChild.signalCode === null) chatChild.kill()
    await rm(temporary, { recursive: true, force: true }).catch(() => {})
    assert(graceful, `Electron Node backend did not finish graceful Job shutdown: ${stderr}`)
  }
}, { timeout: 75000 })
