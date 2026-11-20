import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const electron = require("electron")
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const backend = resolve(root, "plugins/chat-workspace/dist/backend/main.mjs")

test("Electron Host launches only the compiled Node workspace owner, never Bun or a TS source entry", () => {
  const launcher = readFileSync(resolve(root,
    "host/desktop/src/desktop_host.workspace_runtime.support_public.ts"), "utf8")
  const host = readFileSync(resolve(root,
    "host/desktop/src/desktop_host.public.ts"), "utf8")
  const descriptor = readFileSync(resolve(root, "plugins/chat-workspace/src/plugin.public.ts"), "utf8")
  assert.match(launcher, /spawn\(jobOwnerExecutable,/)
  assert.match(host, /launchWorkspace\(desktopJobOwner\(root\)\)/)
  assert.match(launcher, /"--parent-pid", String\(process\.pid\)/)
  assert.match(host, /process\.env\.HH_CLI_JOB_BOUND !== "1"/)
  assert.match(host, /spawn\(desktopJobOwner\(root\),/)
  assert.match(launcher, /ELECTRON_RUN_AS_NODE: "1"/)
  assert.doesNotMatch(launcher, /HH_DESKTOP_BUN|spawn\(["']bun["']/)
  assert.match(descriptor, /runtimeEntry: "dist\/backend\/main\.mjs"/)
})

test("Chat Workspace runs under Electron Node without Bun and serves real Desktop bootstrap", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hh-electron-workspace-"))
  const workspace = join(temporary, "workspace")
  await mkdir(workspace)
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", HH_WORKSPACE_HOST_STDIN: "1",
    HH_DESKTOP_ROOT: root,
    HH_DESKTOP_MODEL_GRANT: "test-electron-runtime-grant",
    HH_DESKTOP_WORKSPACE: workspace,
    HH_DESKTOP_CONVERSATION: "new",
    HH_DESKTOP_RUNTIME: resolve(root, "configs/runtimev2.toml"),
    HH_DESKTOP_DATABASE_ROOT: join(temporary, "database"),
    HH_DESKTOP_MCP_CONFIG: resolve(root, "configs/mcp.toml") }
  delete env.HH_DESKTOP_BUN
  const jobOwner = resolve(root, "Debug/job_owner.exe")
  const child = spawn(jobOwner, ["--parent-pid", String(process.pid), "--", electron, backend],
    { cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  let startupTimer
  child.stderr.on("data", bytes => { stderr = (stderr + String(bytes)).slice(-25000) })
  try {
    const ready = new Promise((resolveReady, reject) => {
      let pending = ""
      child.once("error", reject)
      child.once("exit", (code, signal) =>
        reject(Error(`Electron Workspace exited before ready: ${code}, ${signal}: ${stderr}`)))
      child.stdout.on("data", bytes => {
        pending += String(bytes)
        const newline = pending.indexOf("\n")
        if (newline < 0) return
        try {
          const value = JSON.parse(pending.slice(0, newline))
          if (value.type !== "workspace_ready" || typeof value.url !== "string")
            throw Error("Invalid Electron Workspace readiness")
          resolveReady(value.url)
        } catch (cause) { reject(cause) }
      })
    })
    const url = await Promise.race([
      ready,
      new Promise((_, reject) => { startupTimer = setTimeout(() =>
        reject(Error(`Electron Node Workspace startup timed out: ${stderr}`)), 30000) }),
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
      const timeout = setTimeout(() => done(false), 15000)
      child.once("exit", () => { clearTimeout(timeout); done(true) })
    })
    if (!graceful) child.kill()
    await rm(temporary, { recursive: true, force: true }).catch(() => {})
    assert(graceful, `Electron Node backend did not finish graceful Job shutdown: ${stderr}`)
  }
}, { timeout: 45000 })
