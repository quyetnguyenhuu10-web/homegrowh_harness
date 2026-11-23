import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { parse, stringify } from "smol-toml"
import { installedExecutable, installedRuntimeConfig } from "../../../scripts/runtime-install.mjs"
import { splitConversationStorage } from "../../../scripts/migrations/split_conversations.mjs"
import { startIndependentBackendFixture } from "./independent-backend-fixture.mjs"

const desktop = fileURLToPath(new URL("..", import.meta.url))
const terminalMode = process.argv.includes("--terminal")
const root = resolve(desktop, "../.."), executable = installedExecutable("homegrowth_harness.exe")
const audit = resolve(root, ".verify-audit"); await mkdir(audit, { recursive: true })
const temporary = await mkdtemp(resolve(audit, "desktop-native-"))
const workspace = resolve(temporary, "workspace"); await mkdir(workspace)
await splitConversationStorage({ legacyRoot: resolve(temporary, "no-legacy-source"),
  conversationRoot: resolve(temporary, "db"), workspaceRoot: resolve(temporary, "db-workspace"), apply: true })
const signature = `hh/test/desktop-${randomUUID()}`
const credential = (operation, value) => {
  const child = spawnSync(executable, ["--", "credential"], { input: JSON.stringify({ operation, signature, ...(value ? { value } : {}) }),
    encoding: "utf8", windowsHide: true, timeout: 10000 })
  if (child.error) throw child.error
  const result = JSON.parse(child.stdout)
  if (child.status !== 0 || result.error?.type !== "success") throw result.error
}
let stream, requests = 0, body
const firstText = `FIRST_STAGE\n\n${Array.from({ length: 80 }, (_, i) => `Paragraph ${i}: stable streaming content.`).join("\n\n")}\n\n`
const secondText = `SECOND_STAGE\n\n${"More content for streaming growth.\n\n".repeat(20)}`
const writeDelta = text => stream?.write(`data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: text })}\n\n`)
const finishResponse = () => stream?.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed",
  usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } })}\n\ndata: [DONE]\n\n`)
const server = createServer(async (request, response) => {
  if (request.url === "/terminal-next") { await writeFile(resolve(workspace, "release-terminal"), "release"); response.end("ok"); return }
  if (request.url === "/terminal-model-finish") { finishResponse(); response.end("ok"); return }
  if (request.url === "/reply") { writeDelta(firstText); response.end("ok"); return }
  if (request.url === "/next") { writeDelta(secondText); response.end("ok"); return }
  if (request.url === "/finish") {
    writeDelta("FINAL_STAGE\n")
    stream?.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } })}\n\ndata: [DONE]\n\n`)
    response.end("ok"); return
  }
  if (request.method !== "POST" || request.url !== "/v1/responses") { response.statusCode = 404; response.end(); return }
  requests++
  let text = ""; for await (const chunk of request) text += chunk
  body = JSON.parse(text)
  stream = response
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  if (terminalMode) {
    if (requests < 3) {
      const call = requests === 1 ? { name: "LoadTool", arguments: { group: "standard" } }
        : { name: "TerminalRun", arguments: { shell: "cmd", argv: ["/d", "/q"],
          command: `${installedExecutable("node/node.exe")} ${resolve(workspace, "terminal-fixture.cjs")} & exit` } }
      stream.write(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0,
        item: { type: "function_call", id: `fixture-${requests}`, call_id: `fixture-${requests}`, name: call.name, arguments: JSON.stringify(call.arguments) } })}\n\n`)
      finishResponse()
    } else writeDelta("TERMINAL_SESSION_DONE")
    return
  }
  stream.write(`data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", output_index: 0,
    delta: `THINKING_STAGE\n${"Reasoning continues here.\n".repeat(45)}` })}\n\n`)
})
await new Promise(done => server.listen(0, "127.0.0.1", done))
const address = server.address()
const base = `http://127.0.0.1:${address.port}`
let backendFixture
try {
  credential("set", "desktop-synthetic-fixture-only")
  if (terminalMode) await writeFile(resolve(workspace, "terminal-fixture.cjs"), `
    const fs=require('node:fs'),path=require('node:path');
    process.stdout.write('PTY_FIRST_STAGE\\r\\n');
    const timer=setInterval(()=>{if(fs.existsSync(path.join(__dirname,'release-terminal'))){
      clearInterval(timer);process.stdout.write('PTY_SECOND_STAGE\\r\\n');process.exitCode=0;
    }},40);
  `)
  const originalRuntime = installedRuntimeConfig()
  const runtime = parse(await readFile(originalRuntime, "utf8"))
  const absoluteLocators = value => {
    if (!value || typeof value !== "object") return
    if (typeof value.path === "string") value.path = resolve(dirname(originalRuntime), value.path)
    for (const nested of Object.values(value)) absoluteLocators(nested)
  }
  absoluteLocators(runtime.runtime)
  runtime.runtime.session_timeout_ms = terminalMode ? 30000 : 20000
  await writeFile(resolve(temporary, "runtimev2.toml"), stringify(runtime))
  await writeFile(resolve(temporary, "providers.toml"),
    await readFile(resolve(root, "configs/providers.toml"), "utf8"))
  // The Session model API resolves its protocol registry alongside the
  // supplied runtimev2.toml. Retain the real DSL documents, rebasing only
  // this isolated fixture's relative file locators to their source paths.
  const protocolRoot = resolve(root, "configs")
  const registry = JSON.parse(await readFile(resolve(protocolRoot, "model_protocol.json"), "utf8"))
  for (const field of ["database_events", "tool_results", "output_images"])
    if (typeof registry[field] === "string") registry[field] = resolve(protocolRoot, registry[field])
  for (const protocol of Object.values(registry.protocols))
    for (const field of ["history", "usage", "tools_use"])
      if (typeof protocol[field] === "string") protocol[field] = resolve(protocolRoot, protocol[field])
  await writeFile(resolve(temporary, "model_protocol.json"), JSON.stringify(registry))
  await writeFile(resolve(temporary, "settings.toml"), stringify({ active_model: "desktop-fixture", model: [{
    model_id: "desktop-fixture", name: "Desktop fixture", active_endpoint: `${base}/v1/responses`,
    provider_id: "hh-stress", protocol_id: "mock_responses",
    credential_id: signature, context_limit: 100000, compact_threshold: 80000,
    compaction_prompt_path: resolve(root, "COMPACTION.md"), reasoning_efforts: [], include_thinking_in_history: true,
  }] }))
  backendFixture = await startIndependentBackendFixture({
    root, repository: workspace, databaseRoot: resolve(temporary, "db"),
    workspaceRoot: resolve(temporary, "db-workspace"),
    runtimePath: resolve(temporary, "runtimev2.toml"),
    protocolPath: resolve(temporary, "model_protocol.json"), providerOrigins: [base],
  })
  const env = { ...process.env, HH_DESKTOP_FIXTURE_CONTROL: base }
  delete env.HH_CHAT_HOST_GRANT
  delete env.HH_ROOT_API_TOKEN
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(process.execPath, [resolve(desktop, "scripts/start.mjs"),
    terminalMode ? "--smoke-terminal" : "--smoke-stream", "--profile", resolve(temporary, "profile"),
    "--chat-model-url", backendFixture.chatModelUrl,
    "--runtime-config", resolve(temporary, "runtimev2.toml")],
    { cwd: desktop, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  let diagnostics = ""
  child.stdout.on("data", bytes => { process.stdout.write(bytes); diagnostics = (diagnostics + bytes.toString()).slice(-16000) })
  child.stderr.on("data", bytes => { process.stderr.write(bytes); diagnostics = (diagnostics + bytes.toString()).slice(-16000) })
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("exit", done) })
  if (code !== 0) throw Error(`Electron streaming test exited ${code}: ${diagnostics}`)
  if (requests !== (terminalMode ? 3 : 1) || body?.model !== "desktop-fixture") throw Error("Unexpected native fixture model request count")
  const index = new DatabaseSync(resolve(temporary, "db", "catalog.sqlite"), { readOnly: true })
  const owners = index.prepare("SELECT id FROM conversations ORDER BY rowid").all()
  index.close()
  if (owners.length !== 1) throw Error("Expected one conversation in the migrated root index")
  const conversationId = owners[0].id
  const transcript = new DatabaseSync(resolve(temporary, "db", conversationId, "conversation.db"), { readOnly: true })
  try {
    const expected = terminalMode ? "Desktop native terminal fixture" : "Desktop streaming fixture"
    const initial = transcript.prepare("SELECT data_json FROM events WHERE type='user_message' ORDER BY row_position LIMIT 1").get()
    if (typeof initial?.data_json !== "string" || !initial.data_json.includes(expected))
      throw Error("User Send was not persisted")
  } finally { transcript.close() }
  if (terminalMode) {
    const database = new DatabaseSync(resolve(temporary, "db", conversationId, "conversation.db"), { readOnly: true })
    try {
      const commands = database.prepare("SELECT terminal_id, command_id, completed FROM terminal_command_streams").all()
      if (commands.length !== 1 || commands[0].completed !== 1) throw Error("Native command finish was not persisted in its conversation")
      const command = commands[0]
      const chunks = database.prepare("SELECT bytes FROM terminal_stream_chunks WHERE terminal_id = ? AND command_id = ? ORDER BY id")
        .all(command.terminal_id, command.command_id)
      const output = Buffer.concat(chunks.map(chunk => Buffer.from(chunk.bytes))).toString("utf8")
      if (!output.includes("PTY_FIRST_STAGE") || !output.includes("PTY_SECOND_STAGE")) throw Error("Native PTY output was not persisted")
    } finally { database.close() }
  }
  console.log(JSON.stringify({ nativeSession: true, terminal: terminalMode, modelRequests: requests, database: true, artifacts: temporary }))
} finally {
  await backendFixture?.close()
  stream?.end(); server.closeAllConnections(); await new Promise(done => server.close(done))
  credential("erase")
}
