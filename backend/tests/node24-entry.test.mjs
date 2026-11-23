import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "smol-toml"

const root = fileURLToPath(new URL("../..", import.meta.url))
const native = parse(readFileSync(resolve(root, "configs/runtimev2.toml"), "utf8"))
  .runtime?.session_runtime_executable?.path
const enabled = process.platform === "win32" && typeof native === "string"
  && existsSync(native) && existsSync(resolve(root, "plugins/chat-workspace/dist/desktop/index.html"))

test("standalone Node 24 Root Backend binds HTTP before any Chat client connects", {
  skip: !enabled && "Installed Windows native runtime and compiled desktop assets required",
  timeout: 45000,
}, async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hh-root-node24-"))
  const databaseRoot = join(temporary, "database")
  const workspaceDbRoot = `${databaseRoot}-workspace`
  const workspace = join(temporary, "workspace")
  let child
  try {
    await Promise.all([mkdir(databaseRoot), mkdir(workspaceDbRoot), mkdir(workspace)])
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
    const env = { ...process.env,
      HH_WORKSPACE_HOST_STDIN: "1",
      HH_DESKTOP_WORKSPACE: workspace,
      HH_DESKTOP_CONVERSATION: "new",
      HH_DESKTOP_RUNTIME: resolve(root, "configs/runtimev2.toml"),
      HH_DESKTOP_DATABASE_ROOT: databaseRoot,
      HH_DESKTOP_MCP_CONFIG: resolve(root, "configs/mcp.toml"),
      HH_DESKTOP_MODEL_GRANT: "test-native-node24", }
    for (const name of ["ELECTRON_RUN_AS_NODE", "HH_CHAT_GATEWAY_OWNER_TOKEN",
      "HH_CHAT_REMOTE_LAN_IP", "HH_CHAT_REMOTE_PORT"]) delete env[name]
    child = spawn(process.execPath, [resolve(root, "backend/scripts/start.mjs")], {
      cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    })
    let stderr = ""
    child.stderr.on("data", data => { stderr = (stderr + data.toString()).slice(-16000) })
    const descriptor = await new Promise((done, fail) => {
      let stdout = ""
      const timeout = setTimeout(() => fail(Error(`Root Backend readiness timeout: ${stderr}`)), 30000)
      const complete = (action, value) => { clearTimeout(timeout); action(value) }
      child.once("error", cause => complete(fail, cause))
      child.once("exit", (code, signal) => complete(fail,
        Error(`Root Backend exited before ready (code=${code}, signal=${signal}): ${stderr}`)))
      child.stdout.on("data", bytes => {
        stdout += bytes.toString()
        const newline = stdout.indexOf("\n")
        if (newline < 0) return
        try { complete(done, JSON.parse(stdout.slice(0, newline))) }
        catch (cause) { complete(fail, cause) }
      })
    })
    assert.equal(descriptor.type, "root_ready")
    const url = new URL(descriptor.url)
    assert.equal(url.hostname, "127.0.0.1")
    assert.equal(url.pathname, "/index.html")
    const page = await fetch(url)
    assert.equal(page.status, 200)
    const reply = await fetch(new URL("./api", url), { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "bootstrap" } }), })
    assert.equal(reply.status, 200)
    const data = await reply.json()
    assert.equal(data.value, null)
    assert.deepEqual(Object.keys(data.error).sort(),
      ["source", "operation", "type", "message", "data", "causes"].sort())
    assert.equal(data.error.operation, "workspace_request")
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      const exited = await Promise.race([
        new Promise(done => child.once("exit", () => done(true))),
        new Promise(done => setTimeout(() => done(false), 12000)),
      ])
      if (!exited) child.kill()
    }
    await rm(temporary, { recursive: true, force: true })
  }
})
