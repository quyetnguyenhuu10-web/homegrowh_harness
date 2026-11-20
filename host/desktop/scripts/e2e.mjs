import { normalize_error } from "@hh/error-contract"
import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { parse, stringify } from "smol-toml"
import { installedExecutable, installedRuntimeConfig } from "../../../scripts/runtime-install.mjs"

const desktop = fileURLToPath(new URL("..", import.meta.url))
const terminalMode = process.argv.includes("--terminal")
const root = resolve(desktop, "../.."), executable = installedExecutable("homegrowth_harness.exe")
const audit = resolve(root, ".verify-audit"); await mkdir(audit, { recursive: true })
const temporary = await mkdtemp(resolve(audit, "desktop-native-"))
const workspace = resolve(temporary, "workspace"); await mkdir(workspace)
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
  await writeFile(resolve(temporary, "settings.toml"), stringify({ active_model: "desktop-fixture", model: [{
    model_id: "desktop-fixture", name: "Desktop fixture", active_endpoint: `${base}/v1/responses`,
    provider_id: "hh-stress", protocol_id: "mock_responses",
    credential_id: signature, context_limit: 100000, compact_threshold: 80000,
    compaction_prompt_path: resolve(root, "COMPACTION.md"), reasoning_efforts: [], include_thinking_in_history: true,
  }] }))
  const env = { ...process.env, HH_DESKTOP_FIXTURE_CONTROL: base }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(process.execPath, [resolve(desktop, "scripts/start.mjs"),
    terminalMode ? "--smoke-terminal" : "--smoke-stream", "--profile", resolve(temporary, "profile"),
    "--workspace", workspace, "--db-root", resolve(temporary, "db"), "--runtime-config", resolve(temporary, "runtimev2.toml")],
    { cwd: desktop, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  let diagnostics = ""
  child.stdout.on("data", bytes => { process.stdout.write(bytes); diagnostics = (diagnostics + bytes.toString()).slice(-16000) })
  child.stderr.on("data", bytes => { process.stderr.write(bytes); diagnostics = (diagnostics + bytes.toString()).slice(-16000) })
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("exit", done) })
  if (code !== 0) throw Error(`Electron streaming test exited ${code}: ${diagnostics}`)
  if (requests !== (terminalMode ? 3 : 1) || body?.model !== "desktop-fixture") throw Error("Unexpected native fixture model request count")
  const { listConversations } = await import("../lib/conversation_list/dist/conversation_list.public.js")
  const conversations = await listConversations(resolve(temporary, "db"), normalize_error)
  if (conversations[0]?.first_user_messages[conversations[0].conversation_ids[0]] !== (terminalMode ? "Desktop native terminal fixture" : "Desktop streaming fixture")) throw Error("User Send was not persisted")
  if (terminalMode) {
    const owner = conversations[0], conversationId = owner.conversation_ids[0]
    const database = new DatabaseSync(resolve(temporary, "db", owner.repo, conversationId, "conversation.db"), { readOnly: true })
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
  stream?.end(); server.closeAllConnections(); await new Promise(done => server.close(done))
  credential("erase")
}
