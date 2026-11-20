import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join, resolve } from "node:path"

import { createChatRenderBuffer } from "../../tui/src/index.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import { createDatabaseApi } from "../src/package/host_chat.public.js"
import { HubChannel } from "@hh/message-hub/channel"
import { normalize_error } from "@hh/error-contract"
import type { PreparedSessionConfig } from "../src/lib/session-config-api.js"
import { createChatOrchestrator } from "../src/package/host_chat.public.js"
import { runSessionModel } from "../src/package/host_chat.public.js"

const root = resolve(import.meta.dir, "../../../../..")
const enabled = process.env.HH_SESSION_RUNTIME_INTEGRATION === "1" && process.platform === "win32"

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Native Cancel integration did not reach the expected state")
    await Bun.sleep(5)
  }
}

async function removeFixture(directory: string): Promise<void> {
  if (!directory.startsWith(join(root, "build/cancel-integration-"))) throw new Error("Unexpected fixture cleanup target")
  // Bun's close event marks termination before its thread/native SQLite
  // destructors finish; retry only the observed Windows sharing failure.
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EBUSY" || attempt >= 40) throw error
      await Bun.sleep(25)
    }
  }
}

test.skipIf(!enabled)("/cancel crosses the real Host worker, plugin, native Session and SQLite, then restores one TUI tool row", async () => {
  const nativeRuntime = join(root, "build/package/sessions/Release/session_runtime.exe")
  const credential = join(root, "executable/credential.exe")
  await Promise.all([access(nativeRuntime), access(credential)])
  const directory = await mkdtemp(join(root, "build/cancel-integration-"))
  const signature = `hh-test/cancel/${randomUUID()}`
  const repoJsonPath = join(directory, "repo.json")
  const settingsPath = join(directory, "runtime.toml")
  const dbFile = "conversation.db"
  const caught: unknown[] = []
  let credentialStored = false
  let requests = 0
  let runTask: Promise<void> | undefined
  let runFinished = false
  const databaseWorkers: Worker[] = []
  const fixtureDatabase = async () => {
    const NativeWorker = globalThis.Worker
    // Retain the real workers only to release this fixture's native SQLite
    // handles at teardown; no worker messages or database results are mocked.
    globalThis.Worker = class extends NativeWorker {
      constructor(...args: ConstructorParameters<typeof NativeWorker>) {
        super(...args)
        databaseWorkers.push(this)
      }
    }
    try { return await createDatabaseApi(undefined, normalize_error, HubChannel.own) }
    finally { globalThis.Worker = NativeWorker }
  }

  const credentialOperation = async (operation: "set" | "erase") => {
    const child = spawn(credential, [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer | string) => { stdout += chunk.toString() })
    child.stderr.on("data", (chunk: Buffer | string) => { stderr += chunk.toString() })
    const finished = new Promise<number | null>((done, reject) => {
      child.once("error", reject)
      child.stdin.once("error", reject)
      child.stdout.once("error", reject)
      child.stderr.once("error", reject)
      child.once("close", (code) => { done(code) })
    })
    child.stdin.end(JSON.stringify({ operation, signature, ...(operation === "set" ? { value: "local-fixture-key" } : {}) }))
    expect(await finished, stderr).toBe(0)
    const output: unknown = JSON.parse(stdout)
    expect(output).toMatchObject({ value: true, error: { type: "success" } })
  }

  // No ACL changes, user credentials or remote provider calls. The only
  // secret-store entry belongs to this fixture and is erased in finally.
  const server = createServer((request, response) => {
    request.resume()
    request.on("error", (error) => response.destroy(error))
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "waiting for cancellation" } }] })}\n\n`)
    requests++
    // Deliberately no more traffic or end marker: Cancel must wake idle I/O.
  })

  try {
    await writeFile(join(directory, "fixture-credential-signature.txt"), signature)
    const runtimeSource = await readFile(join(root, "configs/runtime.toml"), "utf8")
    const runtimeLine = /^session_runtime_executable\s*=.*$/m
    expect(runtimeLine.test(runtimeSource)).toBe(true)
    const configLine = /^config_directory\s*=.*$/m
    expect(configLine.test(runtimeSource)).toBe(true)
    await writeFile(settingsPath, runtimeSource
      .replace(runtimeLine, `session_runtime_executable = { path = ${JSON.stringify(nativeRuntime.replaceAll("\\", "/"))} }`)
      .replace(configLine, `config_directory = { path = ${JSON.stringify(directory.replaceAll("\\", "/"))}, access = "read_only" }`))
    const repository = {
      path: directory, access: "full_access" as const,
      filesystem_access: "read_write" as const, network_access: "internet_client" as const,
    }
    const repoSource = `${JSON.stringify({ conversation_id: "cancel-native", repository })}\n`
    await writeFile(repoJsonPath, repoSource)
    await credentialOperation("set")
    credentialStored = true

    const listening = once(server, "listening")
    server.listen(0, "127.0.0.1")
    await listening
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("Fixture HTTP listener has no TCP address")
    const endpoint = `http://127.0.0.1:${address.port}/v1/chat/completions`
    if (process.env.HH_CANCEL_TEST_TRACE === "1") console.error("cancel fixture: opening database worker")
    const database = await fixtureDatabase()
    if (process.env.HH_CANCEL_TEST_TRACE === "1") console.error("cancel fixture: database worker ready")
    const conversation = {
      currentConversation: () => ({
        conversation_id: "cancel-native", db_path: directory, db_file: dbFile, repository,
      }),
      setAccess: async () => {},
      acquireAccessPending: async () => { throw new Error("Fixture must use the existing runner's native lease") },
      completePendingAccess: async () => { throw new Error("Fixture must use the existing runner's native lease") },
      setErrorHandler: () => {},
    } satisfies ConversationApi
    const renderBuffer = createChatRenderBuffer()
    const statuses: string[] = []
    let runningId: string | undefined
    renderBuffer.subscribe(() => {
      for (const item of renderBuffer.snapshot()) {
        if (item.type !== "tool" || item.name !== "cancel") continue
        statuses.push(item.payload.status)
        if (item.payload.status === "running") runningId = item.id
      }
    })
    const options = {
      workspace: directory, conversation, database,
      modelApi: { setActiveModel: async () => {} },
      models: [{ provider: "openai", model_id: "cancel-native-fixture", name: "fixture",
        credential_signature: signature, context_limit: 64000 }],
      activeModelId: "cancel-native-fixture",
      accessOptions: [{ ...repository, id: "full_access", description: "fixture" }],
      renderBuffer,
      sessionConfig: { build: async (_workspace: string, _conversationId: string, _modelId: string,
        history: unknown[], current: Record<string, unknown>): Promise<PreparedSessionConfig> => ({
        repo_json_path: repoJsonPath,
        model: { id: "cancel-native-fixture", url: endpoint, credential_signature: signature },
        protocol: { registry_path: join(root, "configs/model_protocol.json") },
        conversation: { history, current, context_prompt: "", compaction_prompt: "",
          terminal_owner_id: "cancel-native-fixture",
          conversation_db_path: join(directory, "cancel-native-fixture") },
        tools: { definitions: [], result_timeout_ms: -1 },
        context: { limit_tokens: 64000, compact_threshold_tokens: 60000 },
        runtime: { workspace_path: directory, runtime_path: settingsPath, session_timeout_ms: -1 },
      }) },
      runSession: ((config, buffer, expose) => {
        if (process.env.HH_CANCEL_TEST_TRACE === "1") console.error("cancel fixture: starting native runner worker")
        runTask = runSessionModel(config, buffer, expose).finally(() => { runFinished = true })
        return runTask
      }) satisfies typeof runSessionModel,
      onError: (error: unknown) => { caught.push(error) },
    }
    const orchestrator = createChatOrchestrator(options)
    const activities: string[] = []
    orchestrator.activityBuffer.subscribe((activity) => { activities.push(activity) })
    orchestrator.inputBuffer.push({ type: "send", id: "user-1", text: "hello",
      items: { model_id: "cancel-native-fixture", access: "full_access" } })
    await until(() => requests === 1 || caught.length > 0)
    if (process.env.HH_CANCEL_TEST_TRACE === "1") console.error("cancel fixture: provider request received", caught)
    expect(caught).toEqual([])
    expect(runFinished).toBe(false)

    const cancelStart = performance.now()
    orchestrator.inputBuffer.push({ type: "send", id: "cancel-1", text: "/cancel", items: {} })
    orchestrator.inputBuffer.push({ type: "send", id: "cancel-duplicate", text: "/cancel", items: {} })
    await until(() => statuses.includes("completed") || caught.length > 0)
    await runTask
    expect(performance.now() - cancelStart).toBeLessThan(3000)
    expect(caught).toEqual([])
    expect(activities).toContain("Đang đóng phiên")
    expect(orchestrator.activityBuffer.value()).toBe("")
    expect(statuses).toContain("running")
    expect(statuses).not.toContain("failed")
    expect(requests).toBe(1)
    const rows = renderBuffer.snapshot().filter((item) => item.type === "tool" && item.name === "cancel")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: runningId, payload: { status: "completed" } })
    expect(await readFile(repoJsonPath, "utf8")).toBe(repoSource)

    const events = (await database.page(directory, dbFile)).events
    expect(events.filter((event) => event.type.startsWith("cancel_")).map((event) => event.type))
      .toEqual(["cancel_started", "cancel_finished"])
    expect(events.filter((event) => event.type === "user_message")).toHaveLength(1)

    // A new DB worker and Orchestrator cannot use the previous run's RAM.
    const restored = createChatRenderBuffer()
    await createChatOrchestrator({ ...options, database: await fixtureDatabase(), renderBuffer: restored }).restoreLatest()
    expect(restored.snapshot().filter((item) => item.type === "tool" && item.name === "cancel"))
      .toEqual(rows)
  } finally {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((done, reject) => {
      server.close((error) => { if (error) reject(error); else done() })
    })
    await runTask?.catch(() => {})
    if (credentialStored) await credentialOperation("erase")
    await Promise.all(databaseWorkers.map((worker) => new Promise<void>((done) => {
      worker.addEventListener("close", () => { done() }, { once: true })
      worker.terminate()
    })))
    // mkdtemp returned this exact, test-owned target under build/.
    await removeFixture(directory)
  }
}, 25000)
