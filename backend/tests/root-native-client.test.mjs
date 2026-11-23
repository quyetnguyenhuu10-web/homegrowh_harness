import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { parse } from "smol-toml"
import { openRootBackend } from "../dist/root.mjs"

const repository = join(import.meta.dirname, "../..")
const runtimePath = join(repository, "configs/runtimev2.toml")
const protocolPath = join(repository, "configs/model_protocol.json")
const runtime = parse(await readFile(runtimePath, "utf8"))
const executable = runtime.runtime.session_runtime_executable.path

test("an independent HTTP client returns a real C++ Session tool result without a Chat process", {
  skip: process.platform !== "win32" || !existsSync(executable),
  timeout: 45000,
}, async () => {
  const databaseRoot = await mkdtemp(join(tmpdir(), "hh-root-native-"))
  const signature = "hh/test/root-native-" + randomUUID()
  const credential = operation => {
    const result = spawnSync(executable, ["--", "credential"], {
      input: JSON.stringify({ operation, signature,
        ...(operation === "set" ? { value: "synthetic-root-loopback-token" } : {}) }),
      windowsHide: true, encoding: "utf8", timeout: 10000,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stderr)
  }
  const providerInputs = []
  const provider = createServer(async (request, response) => {
    const chunks = []
    for await (const part of request) chunks.push(part)
    providerInputs.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
    const delta = providerInputs.length === 1 ? { tool_calls: [{
      index: 0, id: "read-local-fixture", type: "function",
      function: { name: "read", arguments: JSON.stringify({ filePath: "fixture.txt" }) },
    }] } : { content: "Received the original external result." }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.end("data: " + JSON.stringify({
      choices: [{ index: 0, delta }], usage: { prompt_tokens: 100, completion_tokens: 10 },
    }) + "\n\ndata: [DONE]\n\n")
  })
  let root
  let reader
  let wroteCredential = false
  try {
    await new Promise((resolve, reject) => {
      provider.once("error", reject)
      provider.listen(0, "127.0.0.1", resolve)
    })
    credential("set")
    wroteCredential = true
    const endpoint = "http://127.0.0.1:" + provider.address().port
    const token = randomBytes(32).toString("hex")
    root = await openRootBackend({ databaseRoot, catalogDbPath: join(databaseRoot, "catalog.sqlite"),
      runtimePath, protocolPath, nativeExecutable: executable },
    { host: "127.0.0.1", port: 0, token })
    const base = "http://127.0.0.1:" + root.port
    const headers = { Authorization: "Bearer " + token }
    const rpc = async (path, input, signal) => {
      const response = await fetch(base + path, { method: "POST", signal,
        headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(input) })
      const result = await response.json()
      if (result.error !== null) throw result.error
      assert.equal(response.ok, true, `${path} failed`)
      return result.value
    }
    const conversation = await rpc("/v1/conversations", { id: "native" })
    const signal = AbortSignal.timeout(30000)
    const events = await fetch(base + "/session-events", { signal, headers })
    assert.equal(events.status, 200)
    reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
    const definitions = JSON.parse(await readFile(join(repository, "package/tools/src/tool_groups/standard.json"), "utf8"))
      .filter(definition => definition.function.name === "read")
    const profile = JSON.parse(await readFile(protocolPath, "utf8")).protocols.mock_chat
    const admission = await rpc("/v1/session/send", {
      request: { conversationId: conversation.id, sendId: "first", text: "Read the fixture." },
      model: { provider: profile.transport_provider,
        profile: { vendor: profile.transport_provider, endpoint: profile.request.endpoint },
        staticConfig: {
          model: { id: "fixture", url: endpoint + "/v1/chat/completions",
            credential_signature: signature, provider_id: "hh-stress",
            protocol_id: "mock_chat", transport_id: "http_sse" },
          protocol: {}, conversation: { compaction_prompt: "" },
          tools: { definitions, result_timeout_ms: 15000 },
          context: { limit_tokens: 20000, compact_threshold_tokens: 16000 },
          runtime: { session_timeout_ms: 25000 },
        },
      },
    }, signal)
    assert.deepEqual(admission, { accepted: true, sendId: "first" })

    const seen = []
    const included = []
    let tail = ""
    let finished
    while (!finished) {
      const next = await reader.read()
      assert.equal(next.done, false, "Root SSE closed before Native Send settled")
      tail += next.value
      for (;;) {
        const split = tail.indexOf("\n\n")
        if (split < 0) break
        const chunk = tail.slice(0, split)
        tail = tail.slice(split + 2)
        const data = chunk.split("\n").find(line => line.startsWith("data: "))
        if (!data) continue
        const frame = JSON.parse(data.slice(6))
        if (frame.event) seen.push(frame.event)
        if (frame.kind === "input_included") included.push(frame)
        if (frame.kind === "send_finished") { finished = frame; break }
        if (frame.kind !== "tool_request") continue
        const { conversationId, sendId, requestId, operation, args } = frame
        const raw = args.packet
        const packet = { version: 1, id: raw.id, events: [], error: null }
        const route = { conversationId, sendId, requestId, operation, packet }
        if (operation === "executor.tool_finish") {
          Object.assign(packet, { operation: "finished", value: true })
        } else {
          assert.equal(raw.call.function.name, "read")
          const input = await rpc("/v1/session/input", { conversationId, sendId, inputId: "native-intervention",
            text: "Native intervention while the tool is pending." }, signal)
          assert.equal(input.input_id, "native-intervention")
          assert.equal(input.status, "queued")
          Object.assign(packet, { operation: "executed", value: { tool_call: raw.call,
            result_message: { role: "tool", tool_call_id: raw.call.id, content: "external result" } } })
          Object.assign(route, { turnId: args.turnId, toolIndex: args.toolIndex, toolCallId: args.toolCallId })
          await assert.rejects(rpc("/v1/tool/result", { ...route, toolCallId: "other-call" }, signal),
            { operation: "tool_result", type: "validation_error" })
          await assert.rejects(rpc("/v1/tool/result", { ...route, packet: {
            ...packet, value: { ...packet.value, tool_call: { ...raw.call, id: "forged" } },
          } }, signal), { operation: "tool_result", type: "validation_error" })
        }
        assert.equal(await rpc("/v1/tool/result", route, signal), true)
        assert.equal(await rpc("/v1/tool/result", route, signal), true)
      }
    }
    assert.equal(finished.status, "completed", JSON.stringify(finished.error))
    assert.equal(providerInputs.length, 2)
    assert.match(JSON.stringify(providerInputs[1]), /external result/)
    assert.match(JSON.stringify(providerInputs[1]), /Native intervention while the tool is pending/)
    assert.equal(included.length, 1)
    assert.equal(included[0].inputId, "native-intervention")
    assert.equal(included[0].sendId, "first")
    assert.equal(seen.filter(event => event.source === "sessions_v2" && event.type === "tool_result").length, 1)
    const history = await rpc("/v1/conversation/history", { conversationId: conversation.id }, signal)
    assert.equal(history.events.filter(event => event.type === "tool_result").length, 1)
  } finally {
    await reader?.cancel().catch(() => undefined)
    await root?.close()
    provider.closeAllConnections()
    await new Promise(resolve => provider.close(resolve))
    if (wroteCredential) credential("delete")
    await rm(databaseRoot, { recursive: true, force: true })
  }
})
