import assert from "node:assert/strict"
import { test } from "node:test"
import { createRequire } from "node:module"
import { spawn } from "node:child_process"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:http"
import { existsSync } from "node:fs"
import { startIndependentBackendFixture } from "../scripts/independent-backend-fixture.mjs"
import { splitConversationStorage } from "../../../scripts/migrations/split_conversations.mjs"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"

const desktop = resolve(import.meta.dirname, "..")
const root = resolve(desktop, "../..")

test("Independent Workspace Frontend: actual guest process and Host navigation control", { timeout: 100000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), "hh-workspace-frontend-e2e-"))
  let fixture, child
  const methods = []
  const mcp = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    try {
      const input = JSON.parse(Buffer.concat(chunks).toString())
      methods.push(input.method)
      if (!Object.hasOwn(input, "id")) { res.writeHead(202); res.end(); return }
      const result = input.method === "initialize"
        ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "desktop-test", version: "1" } }
        : input.method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] } : undefined
      const body = JSON.stringify({ jsonrpc: "2.0", id: input.id, ...(result ? { result } : { error: { code: -32601, message: "Unknown fixture method" } }) })
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Connection: "close" })
      res.end(body)
    } catch { res.writeHead(400); res.end() }
  })
  await new Promise(done => mcp.listen(0, "127.0.0.1", done))
  try {
    const repository = join(temp, "repo")
    const databaseRoot = join(temp, "data")
    const workspaceRoot = join(temp, "workspace")
    await mkdir(repository)
    await splitConversationStorage({ legacyRoot: join(temp, "empty"), conversationRoot: databaseRoot, workspaceRoot, apply: true })
    fixture = await startIndependentBackendFixture({ root, repository, databaseRoot, workspaceRoot })
    const origin = new URL(fixture.chatModelUrl).origin
    const request = async request => {
      const response = await fetch(origin + "/chat/api", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ request }),
      })
      const packet = await response.json()
      assert.equal(packet.error, null, JSON.stringify(packet.error))
      return packet.value
    }
    const other = await request({ method: "create", repositoryPath: repository })
    await request({ method: "rename_conversation", conversationId: other.id, title: "Header fixture: navigation target" })
    const created = await request({ method: "create", repositoryPath: repository })
    await request({ method: "rename_conversation", conversationId: created.id, title: "Header fixture: original title" })
    const electron = createRequire(import.meta.url)("electron")
    const font = join(process.env.WINDIR ?? "C:\\Windows", "Fonts", "arial.ttf")
    assert.ok(existsSync(font), "Windows test font must exist")
    const env = { ...process.env, HH_WORKSPACE_FRONTEND_NODE: process.execPath, HH_TEST_HEADER_RENAME: "1",
      HH_TEST_APPLICATIONS: "1", HH_TEST_APPLICATION_MCP_URL: "http://127.0.0.1:" + mcp.address().port + "/mcp", HH_TEST_APPLICATION_FONT: font }
    for (const key of ["HH_CHAT_HOST_GRANT", "HH_ROOT_API_TOKEN", "ELECTRON_RUN_AS_NODE",
      "HH_HOST_RUNTIME_URL", "HH_HOST_RUNTIME_TOKEN", "HH_WORKSPACE_FRONTEND_URL", "HH_WORKSPACE_FRONTEND_CONTROL_TOKEN"])
      delete env[key]
    child = spawn(installedExecutable("job_owner.exe"), ["--", electron, desktop, "--hidden",
      "--startup-check", "--profile", join(temp, "profile"),
      "--chat-model-url", fixture.chatModelUrl], { cwd: desktop, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    child.stdout.on("data", bytes => { output += String(bytes) })
    child.stderr.on("data", bytes => { output += String(bytes) })
    const code = await new Promise((done, reject) => {
      const timeout = setTimeout(() => { child.kill(); reject(Error("Frontend Electron startup timed out: " + output)) }, 55000)
      child.once("error", cause => { clearTimeout(timeout); reject(cause) })
      child.once("exit", code => { clearTimeout(timeout); done(code) })
    })
    assert.equal(code, 0, output)
    assert.match(output, /Independent Workspace Frontend: separate renderer PID, hide\/show ACK verified/)
    assert.match(output, /Desktop: five distinct WebContentsViews, original frame and splitter geometry verified/)
    assert.match(output, /Workspace Frontend: original palette, transparent native edges and frame radii verified/)
    assert.match(output, /Desktop Home: independent title renderer, Host Overview action and header geometry verified/)
    assert.match(output, /Desktop Home: backend rename updates independent title renderer/)
    assert.match(output, /Workspace Frontend: navigation document selects chat and Home title/)
    assert.match(output, /Workspace Frontend: conversation child HTTP process, native view, release verified/)
    assert.match(output, /Desktop applications: MCP create\/connect\/disconnect, preferences, fonts, tab history and retained ChatContainer verified/)
    assert.ok(methods.includes("initialize") && methods.includes("notifications/initialized"), "Real MCP fixture must receive native initialization: " + JSON.stringify(methods))
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill()
    await fixture?.close()
    await new Promise(done => { mcp.close(done); mcp.closeAllConnections() })
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
