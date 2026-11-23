import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { channel } from "node:diagnostics_channel"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parse, stringify } from "smol-toml"
import { test } from "node:test"
import { splitConversationStorage } from "../../scripts/migrations/split_conversations.mjs"
import { openRootBackend } from "../dist/root.mjs"

const repo = join(import.meta.dirname, "../..")
const signal = () => AbortSignal.timeout(24000)
const installedRuntimePath = join(repo, "configs/runtimev2.toml")
const installedRuntime = parse(await readFile(installedRuntimePath, "utf8"))
const executable = resolve(dirname(installedRuntimePath), installedRuntime.runtime.session_runtime_executable.path)
const credential = (operation, signature) => {
  const result = spawnSync(executable, ["--", "credential"], {
    input: JSON.stringify({ operation, signature,
      ...(operation === "set" ? { value: "synthetic-chat-endpoint-fixture" } : {}) }),
    windowsHide: true, encoding: "utf8", timeout: 10000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
}

test("Chat starts locally and only calls Root endpoints for requested features", {
  skip: process.platform !== "win32" || !existsSync(executable),
  timeout: 60000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-chat-direct-"))
  const workspaceRoot = join(directory, "links")
  const databaseRoot = join(directory, "root")
  const repository = join(directory, "repo")
  const additional = join(directory, "additional")
  const runtimePath = join(directory, "runtimev2.toml")
  const protocolPath = join(directory, "model_protocol.json")
  const signature = "hh/test/chat-endpoint-" + randomUUID()
  const providerInputs = []
  const provider = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    providerInputs.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
    // The current Native Session advertises ToolCatalog + Execute, not
    // RequestWorkspaceAccess as a top-level provider function. Exercise the
    // supported isolated Execute child and its exact Chat-owned consent UI.
    const delta = providerInputs.length === 1 ? { tool_calls: [{
      index: 0, id: "execute-fixture", type: "function",
      function: { name: "Execute", arguments: JSON.stringify({ calls: [{
        id: "access", tool: "RequestWorkspaceAccess", data: { path: additional },
      }] }) },
    }] } : { content: "Chat endpoint Native proof." }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.end("data: " + JSON.stringify({
      choices: [{ index: 0, delta }],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    }) + "\n\ndata: [DONE]\n\n")
  })
  let reader
  let wroteCredential = false
  const calls = []
  let root
  let child
  const requestTrace = channel("http.server.request.start")
  const observe = ({ request }) => {
    if (request.socket.localPort === root?.port && request.headers["x-test-observer"] !== "1")
      calls.push([request.method, request.url])
  }
  requestTrace.subscribe(observe)
  let diagnostics = ""
  try {
    await Promise.all([mkdir(repository), mkdir(additional)])
    await splitConversationStorage({ legacyRoot: join(directory, "empty"),
      conversationRoot: databaseRoot, workspaceRoot, apply: true })
    await new Promise((resolve, reject) => {
      provider.once("error", reject)
      provider.listen(0, "127.0.0.1", resolve)
    })
    const providerOrigin = "http://127.0.0.1:" + provider.address().port
    credential("set", signature)
    wroteCredential = true
    const runtime = structuredClone(installedRuntime)
    const rebase = entry => {
      if (entry === null || typeof entry !== "object") return
      if (typeof entry.path === "string") entry.path = resolve(dirname(installedRuntimePath), entry.path)
      for (const nested of Object.values(entry)) rebase(nested)
    }
    rebase(runtime.runtime)
    runtime.runtime.session_timeout_ms = 20000
    const protocolDir = join(repo, "configs")
    const protocols = JSON.parse(await readFile(join(protocolDir, "model_protocol.json"), "utf8"))
    for (const field of ["database_events", "tool_results", "output_images"])
      if (typeof protocols[field] === "string") protocols[field] = resolve(protocolDir, protocols[field])
    for (const protocol of Object.values(protocols.protocols))
      for (const field of ["history", "usage", "tools_use"])
        if (typeof protocol[field] === "string") protocol[field] = resolve(protocolDir, protocol[field])
    await Promise.all([
      writeFile(runtimePath, stringify(runtime)),
      copyFile(join(protocolDir, "providers.toml"), join(directory, "providers.toml")),
      writeFile(protocolPath, JSON.stringify(protocols)),
      writeFile(join(directory, "settings.toml"), stringify({
        active_model: "chat-endpoint-fixture",
        model: [{
          model_id: "chat-endpoint-fixture", name: "Chat endpoint fixture",
          active_endpoint: providerOrigin + "/v1/chat/completions",
          provider_id: "hh-stress", protocol_id: "mock_chat", credential_id: signature,
          context_limit: 20000, compact_threshold: 16000,
          compaction_prompt_path: join(repo, "COMPACTION.md"), reasoning_efforts: [],
          include_thinking_in_history: false,
        }],
      })),
    ])
    root = await openRootBackend({ databaseRoot, catalogDbPath: join(databaseRoot, "catalog.sqlite"),
      runtimePath, protocolPath, nativeExecutable: executable },
    { host: "127.0.0.1", port: 0 })
    child = spawn(process.execPath, [join(repo, "plugins/chat-workspace/scripts/start-backend.mjs"),
      "--root-url", "http://127.0.0.1:" + root.port], {
      cwd: repo, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env,
        HH_CHAT_APP_ROOT: repo,
        HH_CHAT_WORKSPACE_ROOT: workspaceRoot, HH_CHAT_INITIAL_REPOSITORY: repository,
        HH_CHAT_RUNTIME_PATH: runtimePath, HH_CHAT_PROTOCOL_PATH: protocolPath,
        HH_CHAT_HTTP_PORT: "0",
      },
    })
    child.stderr.on("data", bytes => { diagnostics = (diagnostics + String(bytes)).slice(-12000) })
    const chat = await new Promise((resolve, reject) => {
      let buffer = ""
      const timeout = setTimeout(() => reject(Error("Chat local listener did not start: " + diagnostics)), 10000)
      const fail = cause => { clearTimeout(timeout); reject(cause) }
      child.once("error", fail)
      child.once("exit", code => fail(Error("Chat exited with " + code + ": " + diagnostics)))
      child.stdout.on("data", bytes => {
        buffer += String(bytes)
        const line = buffer.indexOf("\n")
        if (line < 0) return
        try {
          const descriptor = JSON.parse(buffer.slice(0, line))
          assert.equal(descriptor.type, "chat_control_ready")
          clearTimeout(timeout)
          resolve(descriptor.url)
        } catch (cause) { fail(cause) }
      })
    })
    assert.deepEqual(calls, [])
    const renderer = new URL("/chat/", chat)
    const html = await fetch(new URL("index.html", renderer), { signal: signal() })
    assert.equal(html.status, 200)
    assert.match(await html.text(), /surface\.boot\.js/)
    assert.deepEqual(calls, [])
    const post = async (path, request) => (await fetch(new URL(path, chat), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request }), signal: signal(),
    })).json()
    const modelResult = await post("/v1/models", { method: "models_refresh" })
    assert.equal(modelResult.error, null, JSON.stringify(modelResult.error))
    assert.deepEqual(calls, [], "Chat's local feature may run without contacting Root")

    const created = await post("/v1/chat/requests", { method: "create", repositoryPath: repository })
    assert.equal(created.error, null, JSON.stringify(created.error))
    assert.match(created.value.id, /^[a-f0-9-]{36}$/)
    assert.equal(created.value.repositoryPath, repository)
    assert.deepEqual(calls, [["POST", "/v1/conversations"]])
    const policy = await post("/v1/chat/requests", { method: "set_filesystem_mode",
      conversationId: created.value.id, mode: "workspace_rw_ask" })
    assert.equal(policy.error, null, JSON.stringify(policy.error))
    const history = await fetch("http://127.0.0.1:" + root.port + "/v1/conversations", {
      headers: { "x-test-observer": "1" }, signal: signal(),
    }).then(response => response.json())
    assert.deepEqual(history.value.map(item => item.id), [created.value.id])

    const stream = await fetch("http://127.0.0.1:" + root.port + "/session-events", {
      headers: { "x-test-observer": "1" }, signal: signal(),
    })
    assert.equal(stream.status, 200)
    reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
    const prompts = await fetch(new URL("events", renderer), { signal: signal() })
    const promptReader = prompts.body.pipeThrough(new TextDecoderStream()).getReader()
    const send = await post("/v1/chat/requests", { method: "send", input: {
      type: "send", conversationId: created.value.id, id: "direct-first",
      text: "Send a response through the configured endpoint.",
      items: { model_id: "chat-endpoint-fixture" },
    } })
    assert.equal(send.error, null, JSON.stringify(send.error) + diagnostics)
    assert.deepEqual(send.value, { accepted: true, sendId: "direct-first" })
    let promptBuffer = ""
    let approval
    try {
      while (!approval) {
        const part = await promptReader.read()
        assert.equal(part.done, false, "Chat closed its renderer stream before the local approval")
        promptBuffer += part.value
        for (;;) {
          const separator = promptBuffer.indexOf("\n\n")
          if (separator < 0) break
          const event = promptBuffer.slice(0, separator)
          promptBuffer = promptBuffer.slice(separator + 2)
          if (!event.startsWith("data: ")) continue
          const update = JSON.parse(event.slice(6))
          if (update.type === "workspace_access_requested") approval = update.approval
        }
      }
      assert.equal(approval.toolCallId, "execute-fixture/child/0")
      assert.equal(approval.sendId, "direct-first")
      assert.equal(resolve(approval.path).toLowerCase(), resolve(additional).toLowerCase())
      const accepted = await post("/v1/chat/requests", { method: "workspace_access_decision",
        conversationId: created.value.id, requestId: approval.requestId, allow: true })
      assert.deepEqual(accepted, { value: true, error: null })
    } finally { await promptReader.cancel() }
    let buffer = ""
    let finished
    const rootFrames = []
    while (!finished) {
      const next = await reader.read()
      assert.equal(next.done, false, "Root stream ended before the native Send")
      buffer += next.value
      for (;;) {
        const separator = buffer.indexOf("\n\n")
        if (separator < 0) break
        const packet = buffer.slice(0, separator)
        buffer = buffer.slice(separator + 2)
        const data = packet.split("\n").find(line => line.startsWith("data: "))
        if (data) {
          const frame = JSON.parse(data.slice(6))
          if (frame.sendId === "direct-first") rootFrames.push(frame)
          if (frame.kind === "send_finished" && frame.sendId === "direct-first") finished = frame
        }
      }
    }
    assert.equal(finished.status, "completed", JSON.stringify(finished.error) + diagnostics)
    assert.match(finished.throughPosition, /^[1-9][0-9]*$/,
      "Native completion must carry Root's durable SQLite Send seal")
    const nativeEofIndex = rootFrames.findIndex(frame => frame.kind === "native_eof")
    const sealedIndex = rootFrames.findIndex(frame => frame.kind === "send_finished")
    assert.ok(nativeEofIndex >= 0 && nativeEofIndex < sealedIndex,
      "Native EOF must publish the exact finalizing phase BEFORE SQLite seal")
    const nativeEof = rootFrames[nativeEofIndex]
    assert.equal(nativeEof.sendId, "direct-first")
    assert.ok(Number.isSafeInteger(nativeEof.sendStartedAtMs))
    assert.ok(Number.isSafeInteger(nativeEof.sessionEndedAtMs))
    assert.ok(nativeEof.sessionEndedAtMs >= nativeEof.sendStartedAtMs)
    assert.equal(Object.hasOwn(nativeEof, "finalized"), false,
      "A Native EOF cannot unlock SQLite-sealed actions")
    const userIndex = rootFrames.findIndex(frame => frame.event?.type === "user_message"
      && frame.event?.data?.input_id === "direct-first")
    const toolIndex = rootFrames.findIndex(frame => frame.event?.type === "tool_snapshot"
      || frame.event?.type === "tool_batch_snapshot")
    assert.ok(userIndex >= 0 && userIndex < nativeEofIndex,
      "Original user input must be projected live, not inserted after Native EOF")
    if (toolIndex >= 0)
      assert.ok(userIndex < toolIndex,
        "The native user input must stay ahead of its tool stream")
    assert.equal(providerInputs.length, 2)
    assert.match(JSON.stringify(providerInputs[1]), /approved/)
    assert.match(JSON.stringify(providerInputs[1]), /read_write/)
    const firstTitle = "Send a response through the configured endpoint."
    const rootCatalogUrl = "http://127.0.0.1:" + root.port + "/v1/conversations"
    let generatedTitle = null
    const titleDeadline = Date.now() + 8000
    while (Date.now() < titleDeadline) {
      const catalogPacket = await fetch(rootCatalogUrl, {
        headers: { "x-test-observer": "1" }, signal: signal(),
      }).then(response => response.json())
      generatedTitle = catalogPacket.value.find(item => item.id === created.value.id)?.title
      if (generatedTitle === firstTitle) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(generatedTitle, firstTitle,
      "A completed new conversation must regain its baseline automatic first-Send title")
    assert.deepEqual(calls.slice(0, 3), [
      ["POST", "/v1/conversations"], ["GET", "/session-events"], ["POST", "/v1/session/send"],
    ])
    assert.ok(calls.slice(3).every(([method, path]) => method === "POST"
      && ["/v1/tool/result", "/v1/conversation/title"].includes(path)))
    assert.equal(calls.filter(([, path]) => path === "/v1/conversation/title").length, 1,
      "Chat must submit one confirmed automatic title, not repeat it during rendering")
    const baseline = calls.length
    const ui = async request => (await fetch(new URL("api", renderer), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request }), signal: signal(),
    })).json()
    const preferences = await ui({ method: "set_ui_preferences",
      preferences: { locale: "en", showTodoList: true, userBubbleColor: "#112233" } })
    assert.equal(preferences.error, null)
    const fonts = await fetch(new URL("fonts", renderer), { signal: signal() }).then(response => response.json())
    assert.equal(fonts.error, null)
    assert.equal(calls.length, baseline, "Local font and appearance operations do not call Root")

    const bootstrap = await ui({ method: "bootstrap" })
    assert.equal(bootstrap.error, null)
    assert.equal(bootstrap.value.uiPreferences.locale, "en")
    assert.deepEqual(bootstrap.value.conversations.map(item => item.id), [created.value.id])
    assert.equal(bootstrap.value.conversations[0].title, firstTitle,
      "Chat's navigation projection must expose the first-Send title")
    assert.deepEqual(calls.slice(baseline), [["GET", "/v1/conversations"]])

    const uiEvents = await fetch(new URL("events", renderer), { signal: signal() })
    const viewReader = uiEvents.body.pipeThrough(new TextDecoderStream()).getReader()
    try {
      const opened = await ui({ method: "open", conversationId: created.value.id, viewId: "from-chat" })
      assert.equal(opened.error, null, JSON.stringify(opened.error))
      let content = ""
      while (!content.includes("from-chat")) {
        const next = await viewReader.read()
        assert.equal(next.done, false)
        content += next.value
      }
      assert.match(content, /"type":"render"/)
      assert.match(content, /Chat endpoint Native proof/)
      assert.match(content, /"type":"session_duration"/,
        "A finished conversation must restore its persisted Session duration")
      assert.match(content, /"finalized":true/,
        "A verified SQLite seal must survive Chat history reload")
    } finally { await viewReader.cancel() }

    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNewAAAAASUVORK5CYII=", "base64")
    const uploaded = await fetch(new URL("image-upload/" + created.value.id, renderer), {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: image, signal: signal(),
    }).then(response => response.json())
    assert.equal(uploaded.error, null, JSON.stringify(uploaded.error))
    const retrieved = await fetch(new URL("image/" + created.value.id + "/" + uploaded.value.id, renderer), { signal: signal() })
    assert.equal(retrieved.headers.get("content-type"), "image/png")
    assert.deepEqual(Buffer.from(await retrieved.arrayBuffer()), image)
    const transcript = await ui({ method: "copy_session_raw", conversationId: created.value.id,
      sendId: "direct-first" })
    assert.equal(transcript.error, null, JSON.stringify(transcript.error))
    assert.match(transcript.value.text, /Chat endpoint Native proof/)
    const feedback = await ui({ method: "rate_session", conversationId: created.value.id,
      sendId: "direct-first", rating: "like" })
    assert.deepEqual(feedback, { value: { rating: "like" }, error: null })
    const snapshot = await ui({ method: "get_conversation_database_path", conversationId: created.value.id })
    assert.equal(snapshot.error, null, JSON.stringify(snapshot.error))
    assert.equal(snapshot.value.conversationId, created.value.id)
    assert.ok(snapshot.value.databasePath.startsWith(workspaceRoot))
    assert.equal((await readFile(snapshot.value.databasePath)).subarray(0, 16).toString("utf8"), "SQLite format 3\0")
    assert.ok(calls.some(([method, path]) => method === "GET" && path.endsWith("/database")))

  } finally {
    await reader?.cancel().catch(() => undefined)
    if (child && child.exitCode === null && child.signalCode === null) {
      let forced = false
      await new Promise(resolve => {
        const timer = setTimeout(() => { forced = true; child.kill() }, 12000)
        child.once("exit", () => { clearTimeout(timer); resolve() })
        child.stdin.end()
      })
      assert.equal(forced, false,
        "Chat must shut down on piped stdin EOF without HH_CHAT_STOP_ON_STDIN_EOF")
    }
    requestTrace.unsubscribe(observe)
    await root?.close()
    provider.closeAllConnections()
    await new Promise(resolve => provider.close(resolve))
    if (wroteCredential) credential("delete", signature)
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
