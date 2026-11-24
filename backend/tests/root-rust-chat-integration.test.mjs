// Real Chat direct HTTP -> Rust Root -> Native Session -> original Chat tool
// executor. Opt-in; fixture state is never stored in the installed DB.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { randomUUID, randomBytes, createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parse, stringify } from "smol-toml"
import { test } from "node:test"
import { splitConversationStorage } from "../../scripts/migrations/split_conversations.mjs"

const repo = resolve(import.meta.dirname, "../..")
const enabled = process.env.HH_TEST_RUST_CHAT === "1"
const pause = ms => new Promise(done => setTimeout(done, ms))

function launch(executable, args, env) {
  const child = spawn(executable, args, {
    cwd: repo, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  })
  const state = { child, stdout: "", stderr: "", ended: false }
  child.stdout.setEncoding("utf8").on("data", data => { state.stdout = (state.stdout + data).slice(-32000) })
  child.stderr.setEncoding("utf8").on("data", data => { state.stderr = (state.stderr + data).slice(-32000) })
  child.stdin.on("error", () => {})
  state.exit = new Promise(done => {
    child.once("exit", (code, signal) => { state.ended = true; done({ code, signal }) })
    child.once("error", error => { state.ended = true; done({ error }) })
  })
  return state
}
async function until(fn, deadline, detail) {
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await pause(60)
  }
  assert.fail(detail())
}
async function stop(state) {
  if (!state) return
  state.child.stdin.end()
  let result = await Promise.race([state.exit, pause(12000).then(() => null)])
  if (!result) {
    // The processes here are the direct owned children, not a supervisor or
    // an existing production instance. Give each its normal EOF shutdown.
    state.child.kill()
    await Promise.race([state.exit, pause(3000)])
    assert.fail("Fixture process did not drain on EOF: " + state.stderr)
  }
  assert.deepEqual(result, { code: 0, signal: null }, state.stderr)
}
function credential(executable, operation, signature) {
  const result = spawnSync(executable, ["--", "credential"], {
    input: JSON.stringify({ operation, signature, ...(operation === "set"
      ? { value: "synthetic-rust-chat-integration" } : {}) }),
    windowsHide: true, encoding: "utf8", timeout: 10000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const packet = JSON.parse(result.stdout)
  assert.equal(packet.value, true, JSON.stringify(packet.error))
}

test("actual Chat, Rust and Native execute terminal and conversation tools through canonical remote dispatch", {
  skip: !enabled || process.platform !== "win32",
  timeout: 110000,
}, async () => {
  const rootExe = resolve(process.env.HH_TEST_RUST_ROOT_EXE
    ?? join(repo, "backend/rust/root-backend/target/release/hh-root-transport-g4.exe"))
  const runtimeSource = resolve(process.env.HH_TEST_CHAT_RUNTIME_CONFIG ?? join(repo, "configs/runtimev2.toml"))
  const runtime = parse(await readFile(runtimeSource, "utf8"))
  const nativeExe = resolve(process.env.HH_G4_NATIVE_EXE
    ?? resolve(dirname(runtimeSource), runtime.runtime.session_runtime_executable.path))
  const chatEntry = join(repo, "plugins/chat-workspace/scripts/start-backend.mjs")
  assert.ok(existsSync(rootExe), "Build Rust Root or set HH_TEST_RUST_ROOT_EXE")
  assert.ok(existsSync(nativeExe), "Build Native multicall or set HH_G4_NATIVE_EXE")
  assert.ok(existsSync(join(repo, "plugins/chat-workspace/dist/backend/workspace_service.mjs")),
    "Build current Chat workspace bundle before running this test")

  const dir = await mkdtemp(join(tmpdir(), "hh-rust-chat-"))
  const workspaceRoot = join(dir, "chat")
  const databaseRoot = join(dir, "root")
  const repository = join(dir, "repo")
  const runtimePath = join(dir, "runtimev2.toml")
  const protocolPath = join(dir, "model_protocol.json")
  const signature = "hh/test/rust-chat-" + randomUUID()
  const token = randomBytes(32).toString("hex")
  const marker = "HH_RUST_CHAT_TERMINAL_" + randomBytes(8).toString("hex")
  const finalReply = "Rust Root Chat Native terminal proof."
  const sendId = "rust-chat-terminal"
  // Pipe is the repository's proven sandboxed terminal fixture. Explicitly
  // enable ConPTY for environments with a working private terminal launcher.
  const pty = process.env.HH_TEST_RUST_CHAT_PTY === "1"
  const providerInputs = []
  const recipientInputs = []
  const guide = (await readFile(join(repo, "backend/src/prompt/GUIDE_TOOL.md"), "utf8")).replace(/\r\n/g, "\n").trim()
  let providerFailure
  let sameRepoId, otherRepoId, callerId
  const newTargetId = "agent-new-target"
  const agentText = "Agent delivery " + marker
  let root, chat, reader, wroteCredential = false, primaryError
  const provider = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      assert.equal(request.url, "/v1/chat/completions")
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      const attributed = "id hội thoại: " + callerId + "\nrole: agent\n\n" + agentText
      if (body.messages?.some(message => message.role === "user" && message.content === attributed)) {
        recipientInputs.push(body)
        response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" })
        response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "Recipient received agent input." } }] })
          + "\n\ndata: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })
          + "\n\ndata: [DONE]\n\n")
        return
      }
      providerInputs.push(body)
      const index = providerInputs.length
      assert.ok(index <= 3, "Unexpected provider request")
      const first = index === 1
      if (first) {
        assert.ok(body.tools?.some(tool => tool.function?.name === "Execute"),
          "Actual Native must advertise Execute")
        assert.ok(body.messages?.some(message => message.role === "system"
          && message.content.replace(/\r\n/g, "\n") === guide), "Provider must receive the canonical Root guide without appended instructions")
      } else {
        assert.ok(body.messages?.some(message => message.role === "tool"
          && message.tool_call_id === "terminal-execute"), "Native must carry Chat's real tool result")
      }
      if (index === 3) {
        const listing = body.messages.find(message => message.role === "tool" && message.tool_call_id === "list-execute")
        assert.ok(listing, "Native must carry the real conversation listing")
        const modelText = JSON.stringify(listing.content)
        assert.ok(modelText.includes(callerId), "Listing must include caller")
        assert.ok(modelText.includes(sameRepoId), "Listing must include same-repository conversation")
        assert.ok(!modelText.includes(otherRepoId), "Listing must exclude other repositories")
        assert.ok(!modelText.includes("unavailable"), "Listing must not return the old unavailable error")
      }
      const delta = first ? { tool_calls: [{
        index: 0, id: "terminal-execute", type: "function",
        function: { name: "Execute", arguments: JSON.stringify({
          ...(process.env.HH_TEST_LEGACY_NATIVE_EXECUTE === "1" ? {} : { statusMessage: "Checking the isolated terminal" }),
          calls: [{ id: "terminal", tool: "TerminalRun", data: {
            commands: ["echo " + marker], shell: "cmd", pty, sandbox: true,
          } }, { id: "permissions", tool: "SessionPermissions", data: {} },
          { id: "write", tool: "write", data: { writes: [{ filePath: "broker-proof.txt", content: marker }] } }],
        }) },
      }] } : index === 2 ? { tool_calls: [{
        index: 0, id: "list-execute", type: "function",
        function: { name: "Execute", arguments: JSON.stringify({
          statusMessage: "Listing project conversations",
          calls: [{ id: "list", tool: "ListConversations", data: {} },
            { id: "deliver", tool: "SendMessage", data: { conversationIds: [sameRepoId, otherRepoId, newTargetId], text: agentText } }],
        }) },
      }] } : { role: "assistant", content: finalReply }
      response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" })
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta }] })
        + "\n\ndata: " + JSON.stringify({ choices: [{ index: 0, delta: {},
          finish_reason: index < 3 ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })
        + "\n\ndata: [DONE]\n\n")
    } catch (error) {
      providerFailure = error
      response.destroy(error)
    }
  })
  const signal = () => AbortSignal.timeout(30000)
  const diag = () => JSON.stringify({ providerFailure: providerFailure?.stack,
    root: root?.stderr, chat: chat?.stderr, providerRequests: providerInputs.length,
    toolResults: providerInputs.at(-1)?.messages?.filter(message => message.role === "tool") })
  try {
    await mkdir(repository)
    await splitConversationStorage({ legacyRoot: join(dir, "empty"),
      conversationRoot: databaseRoot, workspaceRoot, apply: true })
    await new Promise((done, fail) => { provider.once("error", fail); provider.listen(0, "127.0.0.1", done) })
    credential(nativeExe, "set", signature)
    wroteCredential = true

    const originalExecutable = resolve(dirname(runtimeSource), runtime.runtime.session_runtime_executable.path)
    const rebase = entry => {
      if (!entry || typeof entry !== "object") return
      if (typeof entry.path === "string") {
        const path = resolve(dirname(runtimeSource), entry.path)
        entry.path = path.toLowerCase() === originalExecutable.toLowerCase() ? nativeExe : path
      }
      for (const nested of Object.values(entry)) rebase(nested)
    }
    rebase(runtime.runtime)
    runtime.runtime.session_timeout_ms = 30000
    runtime.runtime.tool_result_timeout_ms = 15000
    const protocolDir = join(repo, "configs")
    const protocols = JSON.parse(await readFile(join(protocolDir, "model_protocol.json"), "utf8"))
    for (const key of ["database_events", "tool_results", "output_images"])
      if (typeof protocols[key] === "string") protocols[key] = resolve(protocolDir, protocols[key])
    for (const protocol of Object.values(protocols.protocols))
      for (const key of ["history", "usage", "tools_use"])
        if (typeof protocol[key] === "string") protocol[key] = resolve(protocolDir, protocol[key])
    await Promise.all([
      writeFile(runtimePath, stringify(runtime)),
      writeFile(protocolPath, JSON.stringify(protocols)),
      copyFile(join(protocolDir, "providers.toml"), join(dir, "providers.toml")),
      writeFile(join(dir, "settings.toml"), stringify({
        active_model: "rust-chat-fixture",
        model: [{ model_id: "rust-chat-fixture", name: "Rust Chat fixture",
          active_endpoint: "http://127.0.0.1:" + provider.address().port + "/v1/chat/completions",
          provider_id: "hh-stress", protocol_id: "mock_chat", credential_id: signature,
          context_limit: 100000, compact_threshold: 80000,
          compaction_prompt_path: join(repo, "COMPACTION.md"), reasoning_efforts: [],
          include_thinking_in_history: false }],
      })),
    ])
    const env = { ...process.env, HH_ROOT_API_TOKEN: token }
    // Root's physical config, DB and listener are always explicitly isolated.
    root = launch(rootExe, ["--installation", repo, "--database-root", databaseRoot,
      "--catalog-db", join(databaseRoot, "catalog.sqlite"), "--runtime-config", runtimePath,
      "--protocol-registry", protocolPath, "--host", "127.0.0.1", "--port", "0",
      "--supervised", "true"], env)
    const base = await until(() => {
      assert.equal(root.ended, false, diag())
      const match = /G4 Root listener at (127\.0\.0\.1:\d+) .*Native Send: composed/.exec(root.stdout)
      return match && "http://" + match[1]
    }, Date.now() + 15000, diag)
    chat = launch(process.execPath, [chatEntry, "--root-url", base], {
      ...env, HH_CHAT_APP_ROOT: repo, HH_CHAT_WORKSPACE_ROOT: workspaceRoot,
      HH_CHAT_INITIAL_REPOSITORY: repository, HH_CHAT_INITIAL_CONVERSATION_ID: "new",
      HH_CHAT_RUNTIME_PATH: runtimePath, HH_CHAT_PROTOCOL_PATH: protocolPath,
      HH_CHAT_NATIVE_EXECUTABLE: runtime.runtime.tool_runtime_executable.path,
      HH_CHAT_MCP_CONFIG_PATH: join(dir, "empty-mcp.toml"),
      HH_CHAT_HTTP_PORT: "0", HH_CHAT_HOST_GRANT: "",
    })
    const chatUrl = await until(() => {
      assert.equal(chat.ended, false, diag())
      for (const line of chat.stdout.split(/\r?\n/)) {
        try { const packet = JSON.parse(line); if (packet.type === "chat_control_ready") return packet.url }
        catch { /* incomplete line */ }
      }
    }, Date.now() + 15000, diag)
    const post = async (path, request) => {
      const response = await fetch(new URL(path, chatUrl), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request }), signal: signal(),
      })
      const packet = await response.json()
      assert.equal(packet.error, null, JSON.stringify(packet.error) + diag())
      return packet.value
    }
    await post("/v1/models", { method: "models_refresh" })
    const created = await post("/v1/chat/requests", { method: "create", repositoryPath: repository })
    const cid = created.id
    callerId = cid
    assert.match(cid, /^[a-f0-9-]{36}$/)
    sameRepoId = (await post("/v1/chat/requests", { method: "create", repositoryPath: repository })).id
    assert.equal(await post("/v1/chat/requests", { method: "composer_snapshot", conversationId: sameRepoId,
      items: { model_id: "rust-chat-fixture" } }), true)
    const otherRepo = join(dir, "other-repo")
    await mkdir(otherRepo)
    otherRepoId = (await post("/v1/chat/requests", { method: "create", repositoryPath: otherRepo })).id
    await post("/v1/chat/requests", { method: "set_filesystem_mode",
      conversationId: cid, mode: "workspace_rw_ask" })
    const auth = { Authorization: "Bearer " + token }
    const sse = await fetch(base + "/session-events", { headers: auth, signal: AbortSignal.timeout(50000) })
    assert.equal(sse.status, 200)
    reader = sse.body.pipeThrough(new TextDecoderStream()).getReader()
    assert.deepEqual(await post("/v1/chat/requests", { method: "send", input: {
      type: "send", conversationId: cid, id: sendId, text: "Run a terminal command.",
      items: { model_id: "rust-chat-fixture" },
    } }), { accepted: true, sendId })
    let buffer = "", finished
    const frames = []
    const recipientFinishes = new Map()
    while (!finished || recipientFinishes.size < 2) {
      const part = await reader.read()
      assert.equal(part.done, false, "Root SSE closed before durable completion " + diag())
      buffer += part.value
      for (;;) {
        const end = buffer.indexOf("\n\n")
        if (end < 0) break
        const packet = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const data = packet.split("\n").find(line => line.startsWith("data: "))
        if (!data) continue
        const frame = JSON.parse(data.slice(6))
        if (frame.kind === "send_finished" && [sameRepoId, newTargetId].includes(frame.conversationId))
          recipientFinishes.set(frame.conversationId, frame)
        if (frame.sendId !== sendId) continue
        frames.push(frame)
        if (frame.kind === "send_finished") finished = frame
      }
    }
    assert.equal(finished.status, "completed", JSON.stringify(finished) + diag())
    assert.match(finished.throughPosition, /^[1-9]\d*$/)
    assert.ok(frames.findIndex(f => f.kind === "native_eof") >= 0)
    assert.ok(frames.findIndex(f => f.kind === "native_eof") < frames.findIndex(f => f.kind === "send_finished"))
    assert.equal(providerFailure, undefined)
    assert.equal(providerInputs.length, 3)
    assert.equal(recipientInputs.length, 2)
    assert.ok([...recipientFinishes.values()].every(frame => frame.status === "completed"))
    assert.ok(!frames.some(f => f.kind === "external_tool_ready" || f.operation === "session.external_result" || f.operation === "executor.list_conversations"))
    assert.ok(!frames.some(f => f.event?.source === "session_runtime" && f.event?.data?.opcode === 17),
      "Conversation tools must never be staged with opcode 17")
    const dispatches = frames.filter(f => f.kind === "tool_request" && f.operation === "executor.tool_dispatch")
    assert.equal(dispatches.length, 5)
    assert.equal(dispatches[0].args.turnId, dispatches[1].args.turnId)
    assert.equal(dispatches[0].args.toolIndex, dispatches[1].args.toolIndex)
    assert.notEqual(dispatches[0].args.toolCallId, dispatches[1].args.toolCallId)
    const listDispatch = dispatches.find(f => f.args.packet.call.function.name === "ListConversations")
    const sendDispatch = dispatches.find(f => f.args.packet.call.function.name === "SendMessage")
    assert.equal(listDispatch.args.toolCallId, "list-execute/child/0")
    assert.equal(sendDispatch.args.toolCallId, "list-execute/child/1")
    assert.equal(listDispatch.args.turnId, sendDispatch.args.turnId)
    assert.equal(listDispatch.args.toolIndex, sendDispatch.args.toolIndex)
    assert.match(JSON.stringify(providerInputs[1].messages.filter(m => m.role === "tool")), /active_repository/)
    assert.equal(await readFile(join(repository, "broker-proof.txt"), "utf8"), marker)
    const logDir = join(workspaceRoot, cid, "terminal_logs")
    const matchingLog = await until(async () => {
      try {
        for (const entry of await readdir(logDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const log = await readFile(join(logDir, entry.name, "terminal.log"), "utf8").catch(() => "")
          if (log.includes(marker)) return { terminalId: entry.name, log }
        }
      } catch (cause) { if (cause.code !== "ENOENT") throw cause }
    }, Date.now() + 5000, () => "Actual Chat-owned terminal output missing " + diag())
    assert.ok(matchingLog)
    assert.equal(existsSync(join(databaseRoot, cid, "terminal_logs")), false,
      "Root must not own native terminal logs")

    let transcript = "", cursor
    for (let pageIndex = 0; ; pageIndex++) {
      assert.ok(pageIndex < 100, "Transcript pagination did not terminate")
      const page = await post("/chat/api", { method: "copy_session_raw", conversationId: cid, sendId, cursor })
      transcript += page.text
      if (page.nextCursor === undefined) break
      assert.notEqual(page.nextCursor, cursor)
      cursor = page.nextCursor
    }
    assert.match(transcript, /Rust Root Chat Native terminal proof/)
    assert.match(transcript, /TerminalRun/)
    const snapshot = await fetch(base + "/v1/conversation/" + cid + "/database", { headers: auth, signal: signal() })
    assert.equal(snapshot.status, 200)
    const snapshotPath = join(dir, "snapshot.sqlite")
    await writeFile(snapshotPath, Buffer.from(await snapshot.arrayBuffer()))
    const db = new DatabaseSync(snapshotPath, { readOnly: true })
    try {
      const receipt = db.prepare("SELECT through_position,event_count FROM send_finalization_receipts WHERE send_id=?").get(sendId)
      assert.equal(String(receipt.through_position), finished.throughPosition)
      assert.ok(receipt.event_count > 0)
      const raw = db.prepare("SELECT data_json FROM events WHERE type='content_snapshot'").all()
      assert.ok(raw.some(row => row.data_json.includes(finalReply)))
      const listResult = db.prepare("SELECT data_json FROM events WHERE type='tool_result'").all()
        .map(row => JSON.parse(row.data_json)).find(row => row.call_id === "list-execute")
      assert.ok(listResult)
      const listChild = JSON.parse(listResult.result.content).results.find(row => row.id === "list")
      assert.equal(listChild.error, null)
      const resultText = JSON.stringify(listChild.value)
      assert.ok(resultText.includes(callerId) && resultText.includes(sameRepoId))
      assert.ok(!resultText.includes(otherRepoId))
      assert.ok(resultText.includes("active") && resultText.includes("idle"))
      const deliveryChild = JSON.parse(listResult.result.content).results.find(row => row.id === "deliver")
      assert.equal(deliveryChild.error, null)
      const deliveries = deliveryChild.value.deliveries
      assert.deepEqual(deliveries.map(row => row.conversationId), [sameRepoId, otherRepoId, newTargetId])
      assert.equal(deliveries[1].value, null)
      assert.match(deliveries[1].error.message, /same repository/)
      for (const row of [deliveries[0], deliveries[2]]) {
        assert.equal(row.error, null)
        const expectedId = "tool-send-" + createHash("sha256").update(JSON.stringify([
          cid, sendId, sendDispatch.args.turnId, sendDispatch.args.toolIndex, sendDispatch.args.toolCallId, "", row.conversationId,
        ])).digest("hex")
        assert.deepEqual(row.value, { accepted: true, inputId: expectedId, conversationId: row.conversationId, delivery: "send" })
        assert.equal(recipientFinishes.get(row.conversationId).sendId, expectedId)
      }
    } finally { db.close() }
    console.log("Actual Chat -> Rust -> Native TerminalRun proof: " + JSON.stringify({
      conversation: cid, send: sendId, terminalId: matchingLog.terminalId, pty,
      requests: providerInputs.length, throughPosition: finished.throughPosition,
    }))
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    await reader?.cancel().catch(() => {})
    const cleanup = []
    try { await stop(chat) } catch (error) { cleanup.push(error) }
    try { await stop(root) } catch (error) { cleanup.push(error) }
    provider.closeAllConnections()
    if (provider.listening) await new Promise(done => provider.close(done))
    if (wroteCredential) {
      try { credential(nativeExe, "erase", signature) } catch (error) { cleanup.push(error) }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    if (cleanup.length) throw new AggregateError(primaryError ? [primaryError, ...cleanup] : cleanup, "Fixture execution/shutdown failed")
  }
})
