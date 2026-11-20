import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { join, resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import type { HHError } from "@hh/plugin"
import { createChatRenderBuffer } from "../../tui/src/index.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import { createDatabaseApi } from "../src/package/host_chat.public.js"
import { HubChannel } from "@hh/message-hub/channel"
import type { PreparedSessionConfig } from "../src/lib/session-config-api.js"
import { createChatOrchestrator } from "../src/package/host_chat.public.js"
import { runSessionModel, type SessionRunControl } from "../src/package/host_chat.public.js"

const root = resolve(import.meta.dir, "../../../../..")
const enabled = process.platform === "win32" && process.env.HH_TEST_MOCK_PROVIDER === "1"
const fixtureSource = "host_mock_provider_fixture"

function fixtureError(operation: string, message: string, data: unknown[] = []): HHError {
  return { source: fixtureSource, operation, type: "state_error", message, data, causes: [] }
}

async function credential(operation: "set" | "erase", signature: string): Promise<void> {
  try {
    const child = spawn(join(root, "executable/homegrowth_harness.exe"), ["--", "credential"],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    const finished = new Promise<number | null>((done, reject) => {
      const failed = (error: unknown) => reject(normalize_error(error, {
        source: fixtureSource, operation: "credential", data: [{ operation }],
      }))
      child.once("error", failed)
      child.stdin.once("error", failed)
      child.stdout.once("error", failed)
      child.stderr.once("error", failed)
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString() })
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString() })
      child.once("close", done)
    })
    child.stdin.end(JSON.stringify({ operation, signature,
      ...(operation === "set" ? { value: "local-mock-provider-key" } : {}) }))
    expect(await finished, stderr).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ value: true, error: { type: "success" } })
  } catch (error) {
    throw normalize_error(error, { source: fixtureSource, operation: "credential" })
  }
}

test.skipIf(!enabled)("Host persists a user message, calls the native V2 mock provider and persists its reply", async () => {
  const failures: unknown[] = []
  const cleanupErrors: HHError[] = []
  const signature = `hh-test/mock-provider/${randomUUID()}`
  const conversationId = "mock-provider-" + randomUUID()
  let server: Server | undefined
  let stored = false
  let runTask: Promise<void> | undefined
  let runFinished = false
  let control: SessionRunControl | undefined
  let primary: HHError | undefined
  let evidence: { requests: number; user_messages: number; content_snapshots: number; database: string } | undefined
  const cleanup = async (operation: string, action: () => unknown) => {
    try { await action() }
    catch (error) { cleanupErrors.push(normalize_error(error, { source: fixtureSource, operation })) }
  }
  try {
    // Keep the SQLite file under build/ as inspectable integration evidence.
    const directory = await mkdtemp(join(root, "build/mock-provider-"))
    const repoJsonPath = join(directory, "repo.json")
    const repository = { path: directory, access: "internet_client" as const,
      filesystem_access: "read_write" as const, network_access: "internet_client" as const }
    await writeFile(repoJsonPath, JSON.stringify({ conversation_id: conversationId, repository }))
    await credential("set", signature)
    stored = true
    const requests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = []
    server = createServer((request, response) => {
      let body = ""
      const failed = (error: unknown) => {
        failures.push(normalize_error(error, { source: fixtureSource, operation: "http" }))
        response.destroy()
      }
      request.on("error", failed)
      response.on("error", failed)
      request.on("data", (chunk: Buffer) => { body += chunk.toString() })
      request.on("end", () => {
        try {
          requests.push(JSON.parse(body))
          response.writeHead(200, { "content-type": "text/event-stream" })
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0,
            delta: { content: "mock provider reached" } }] })}\n\n`)
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`)
          response.end("data: [DONE]\n\n")
        } catch (error) { failed(error) }
      })
    })
    const http = server
    await new Promise<void>((done, reject) => {
      http.once("error", reject)
      http.listen(0, "127.0.0.1", done)
    })
    const address = http.address()
    if (address === null || typeof address === "string") throw fixtureError("listen", "Missing mock provider address")
    const database = await createDatabaseApi(undefined, normalize_error, HubChannel.own)
    const conversation: ConversationApi = {
      currentConversation: () => ({ conversation_id: conversationId,
        db_path: directory, db_file: "conversation.db", repository }),
      setAccess: async () => {},
      acquireAccessPending: async () => { throw fixtureError("lease", "Use the native V2 runner lease") },
      completePendingAccess: async () => { throw fixtureError("lease", "Use the native V2 runner lease") },
      setErrorHandler: () => {},
    }
    const orchestrator = createChatOrchestrator({
      workspace: directory, conversation, database,
      modelApi: { setActiveModel: async () => {} },
      models: [{ provider: "openai", model_id: "fixture", name: "Local mock",
        credential_signature: signature, context_limit: 64000 }],
      activeModelId: "fixture",
      accessOptions: [{ ...repository, id: "internet_client", description: "Local mock" }],
      renderBuffer: createChatRenderBuffer(),
      sessionConfig: { build: async (_workspace, _conversationId, _modelId,
        history, current): Promise<PreparedSessionConfig> => ({
        repo_json_path: repoJsonPath,
        model: { id: "fixture", url: `http://127.0.0.1:${address.port}/v1/chat/completions`,
          credential_signature: signature },
        protocol: { registry_path: join(root, "configs/model_protocol.json") },
        conversation: { history, current, compaction_prompt: "", terminal_owner_id: conversationId,
          conversation_db_path: join(directory, conversationId) },
        tools: { definitions: [], result_timeout_ms: -1 },
        context: { limit_tokens: 64000, compact_threshold_tokens: 60000 },
        runtime: { workspace_path: directory, runtime_path: join(root, "configs/runtimev2.toml"),
          session_timeout_ms: -1 },
      }) },
      runSession: (config, buffer, expose) => {
        runTask = runSessionModel(config, buffer, value => { control = value; expose?.(value) })
          .finally(() => { runFinished = true })
        return runTask
      },
      onError: error => { failures.push(error) },
    })
    orchestrator.inputBuffer.push({ type: "send", id: "mock-user-1", text: "hello mock",
      items: { model_id: "fixture", access: "internet_client" } })
    const deadline = Date.now() + 90000
    for (;;) {
      if (failures.length !== 0 || runFinished && orchestrator.activityBuffer.value() === "") break
      if (Date.now() >= deadline) throw fixtureError("wait", "Host mock flow did not complete", [{ directory }])
      await Bun.sleep(10)
    }
    expect(failures).toEqual([])
    await runTask
    expect(requests).toHaveLength(1)
    expect(requests[0]?.model).toBe("fixture")
    expect(requests[0]?.messages).toContainEqual({ role: "user", content: "hello mock" })
    const { events } = await database.page(directory, "conversation.db")
    expect(events.filter(event => event.type === "user_message")).toHaveLength(1)
    expect(events.filter(event => event.type === "content_snapshot"))
      .toEqual([expect.objectContaining({ data: expect.objectContaining({ content: "mock provider reached" }) })])
    evidence = { requests: requests.length,
      user_messages: 1, content_snapshots: 1, database: join(directory, "conversation.db") }
  } catch (error) {
    primary = normalize_error(error, { source: fixtureSource, operation: "mock_provider_flow" })
  } finally {
    if (runTask !== undefined && !runFinished && control !== undefined)
      await cleanup("cancel_session", () => control!.cancel())
    if (runTask !== undefined) await cleanup("finish_session", () => runTask)
    if (server !== undefined && server.listening) await cleanup("close_http", async () => {
      await new Promise<void>((done, reject) => server!.close(error => error ? reject(error) : done()))
    })
    if (stored) await cleanup("erase_credential", () => credential("erase", signature))
  }
  if (cleanupErrors.length > 0) throw { ...fixtureError("cleanup", "Mock flow cleanup failed"),
    causes: [...(primary === undefined ? [] : [primary]), ...cleanupErrors] } satisfies HHError
  if (primary !== undefined) throw primary
  console.log("MOCK_PROVIDER_FLOW=PASS", evidence)
}, 120000)
