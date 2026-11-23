import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { resolve, join, relative, sep, isAbsolute, dirname } from "node:path"
import { parse } from "smol-toml"
import { sourceRoot } from "./audit.mjs"
import { splitConversationStorage } from "../migrations/split_conversations.mjs"
import { startIndependentBackendFixture } from "../../host/desktop/scripts/independent-backend-fixture.mjs"

// Real Chat Workspace API test, not a window-visible smoke. The installer
// source setup script selects the database folder; the worker reads only the
// initialized TOML files. Neither global paths nor runtime fallbacks are used.
const idx = process.argv.indexOf("--name")
const name = idx < 0 ? "internal-win-x64-20261111-icon-launch" : process.argv[idx + 1]
const directoryFlag = process.argv.indexOf("--directory")
if (directoryFlag < 0 && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(name))
  throw Error("Invalid stage")
const stage = directoryFlag < 0
  ? resolve(sourceRoot, "release-dist", name)
  : resolve(process.argv[directoryFlag + 1] ?? "")
const offset = relative(resolve(sourceRoot, "release-dist"), stage)
if (!offset || offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset))
  throw Error("Workspace API smoke requires an isolated release-dist installation")
const appRoot = join(stage, "resources/app")
const runtimeRoot = join(stage, "resources/runtime")
const executable = join(stage, "Homegrowh Harness.exe")
const backend = join(appRoot, "backend/dist/main.mjs")
const chat = join(appRoot, "plugins/chat-workspace/dist/backend/workspace_service.mjs")
for (const item of [executable, backend, chat, join(runtimeRoot, "bin/homegrowth_harness.exe")])
  assert.ok(existsSync(item), `Missing test asset: ${item}`)
const fixture = await mkdtemp(resolve(sourceRoot, "release-dist/.workspace-api-"))
const stateRoot = join(fixture, "state")
const selectedDb = join(fixture, "chosen conversation database")
const workspace = join(fixture, "repository")
await mkdir(workspace)
const require = createRequire(join(appRoot, "first-run.cjs"))
const { prepareUserState } = require("./first-run.cjs")
prepareUserState({ appRoot, runtimeRoot, stateRoot, databaseRoot: selectedDb })
const runtimePath = join(stateRoot, "config/runtimev2.toml")
const config = parse(await readFile(runtimePath, "utf8"))
const fromToml = resolve(dirname(runtimePath), config.runtime.session_runtime_executable.path)
assert.equal(fromToml, join(runtimeRoot, "bin/homegrowth_harness.exe"))
assert.equal(parse(await readFile(join(stateRoot, "config/conversation.toml"), "utf8"))
  .storage.conversation_db_directory, selectedDb.replaceAll("\\", "/"))

const workspaceRoot = join(fixture, "chat-workspace")
let backends
async function request(base, message) {
  const response = await fetch(new URL("./api", base), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request: message }), signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.error, null, JSON.stringify(data.error))
  return data.value
}
try {
  await splitConversationStorage({ legacyRoot: join(fixture, "no-legacy-source"),
    conversationRoot: selectedDb, workspaceRoot, apply: true })
  backends = await startIndependentBackendFixture({
    root: appRoot, repository: workspace, databaseRoot: selectedDb, workspaceRoot,
    executable, electronAsNode: true, rootEntry: backend, chatEntry: chat, runtimePath,
    protocolPath: join(appRoot, "configs/model_protocol.json"),
    mcpConfigPath: join(stateRoot, "config/mcp.toml"),
    processEnv: { LOCALAPPDATA: fixture, HH_EXECUTABLE_DIR: join(fixture, "nonexistent-native-bin") },
  })
  const renderer = createHmac("sha256", backends.grant).update("hh-chat-renderer-v1").digest("hex")
  const url = new URL("/" + renderer + "/index.html", backends.chatModelUrl)
  const bootstrap = await request(url, { method: "bootstrap" })
  assert.ok(typeof bootstrap.selectedId === "string" && bootstrap.selectedId.length > 0)
  const conversationId = bootstrap.selectedId
  const repo = join(workspaceRoot, conversationId, "repo.json")
  assert.ok(existsSync(repo), "Chat Workspace did not create the selected database")
  assert.equal(await request(url, { method: "get_access", conversationId }), "none")
  assert.equal(await request(url, { method: "get_filesystem_mode", conversationId }), "workspace_rw_deny")
  assert.equal(await request(url, { method: "get_host_loopback", conversationId }), false)
  await request(url, { method: "set_access", conversationId, access: "internet_client" })
  assert.equal(await request(url, { method: "get_access", conversationId }), "internet_client")
  const saved = JSON.parse(await readFile(repo, "utf8"))
  assert.equal(saved.repository.network_access, "internet_client")
  console.log(JSON.stringify({ ok: true, stage: directoryFlag < 0 ? name : stage, selectedDatabase: selectedDb,
    tested: ["startup_from_toml", "bootstrap", "create_conversation",
      "get_access", "get_filesystem_mode", "get_host_loopback", "set_access", "readback_repo_json"],
    native: fromToml }))
} finally {
  await backends?.close()
  try { await rm(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
  catch { console.error("Isolated diagnostic fixture retained:", fixture) }
}
