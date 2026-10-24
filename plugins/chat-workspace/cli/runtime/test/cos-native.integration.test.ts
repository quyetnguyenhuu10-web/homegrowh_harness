import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { normalize_error, type HHError } from "../../../../../package/error_contract/error.mjs"
import { createChatRenderBuffer } from "../../tui/src/index.js"
import { HubChannel } from "../../../../../lib/message_hub/ts/hub-channel.js"
import type { ConversationApi } from "../src/lib/conversation-api.js"
import { createDatabaseApi } from "../src/lib/database-api.js"
import type { PreparedSessionConfig } from "../src/lib/session-config-api.js"
import { createChatOrchestrator } from "../src/package/chat-orchestrator.js"
import { prepareSessionRunner, runSessionModel, type SessionRunControl } from "../src/package/session-runner.js"

// Opt-in only: this actually sends messages to the user's ChatGPT account.
const enabled = process.platform === "win32" && process.env.HH_TEST_COS_PROVIDER === "1"
const root = resolve(import.meta.dir, "../../../../..")
const source = "cos_native_integration"
const failure = (operation: string, message: string, data: unknown[] = []): HHError => ({
  source, operation, type: "state_error", message, data, causes: [],
})

test.skipIf(!enabled)("COS Responses request calls native Session V2 read tool and returns model answer", async () => {
  const evidence: Record<string, unknown> = {}
  const directory = await mkdtemp(join(root, "build/cos-session-integration-"))
  const workspace = join(directory, "workspace")
  await mkdir(workspace)
  await writeFile(join(workspace, "CONTRACT.md"), "# Native COS Integration Proof\n\nOnly read this file.\n")
  const conversationId = "cos-proof-" + randomUUID()
  const repoJsonPath = join(directory, "repo.json")
  const repository = { path: workspace, access: "internet_client" as const,
    filesystem_access: "read_write" as const, network_access: "internet_client" as const }
  await writeFile(repoJsonPath, JSON.stringify({ conversation_id: conversationId, repository }))
  const toolDefinitions = JSON.parse(await readFile(join(root, "package/tools/src/tool_groups/standard.json"), "utf8"))
  const readTool = toolDefinitions.find((entry: { function?: { name?: string } }) => entry.function?.name === "read")
  if (!readTool) throw failure("read", "Missing canonical Session V2 read tool")

  const hub = await HubChannel.own(`\\\\.\\pipe\\hh-cos-native-${randomUUID()}`,
    join(root, "executable/homegrowth_harness.exe"))

  const database = await createDatabaseApi()
  const errors: HHError[] = []
  const conversation: ConversationApi = {
    currentConversation: () => ({ conversation_id: conversationId, db_path: directory,
      db_file: "conversation.db", repository }),
    setAccess: async () => {},
    acquireAccessPending: async () => { throw failure("lease", "Session owns its native access lease") },
    completePendingAccess: async () => { throw failure("lease", "Session owns its native access lease") },
    setErrorHandler: () => {},
  }
  let running: Promise<void> | undefined
  let finished = false
  let control: SessionRunControl | undefined
  const orchestrator = createChatOrchestrator({
    workspace, conversation, database,
    modelApi: { setActiveModel: async () => {} },
    models: [{ provider: "openai", model_id: "chatgpt-web-cos/default", name: "COS proof",
      credential_signature: "chatgpt-web/local", context_limit: 50000 }],
    activeModelId: "chatgpt-web-cos/default",
    accessOptions: [{ ...repository, id: "internet_client", description: "COS native proof" }],
    renderBuffer: createChatRenderBuffer(),
    sessionConfig: { build: async (_workspace, _conversationId, _modelId, history, current): Promise<PreparedSessionConfig> => ({
      repo_json_path: repoJsonPath,
      model: { id: "chatgpt-web-cos/default", url: "http://127.0.0.1:20131/v1/responses",
        credential_signature: "chatgpt-web/local" },
      protocol: { registry_path: join(root, "configs/model_protocol.json") },
      conversation: { history, current, compaction_prompt: "", terminal_owner_id: conversationId,
        conversation_db_path: join(directory, conversationId) },
      tools: { definitions: [readTool], result_timeout_ms: -1 },
      context: { limit_tokens: 50000, compact_threshold_tokens: 42000 },
      runtime: { workspace_path: workspace, runtime_path: join(root, "configs/runtimev2.toml"),
        session_timeout_ms: -1 },
    }) },
    runSession: (config, buffer, expose) => {
      running = runSessionModel(config, buffer, value => { control = value; expose?.(value) })
        .finally(() => { finished = true })
      return running
    },
    onError: value => errors.push(normalize_error(value, { source, operation: "session" })),
  })
  let primary: HHError | undefined
  try {
    await prepareSessionRunner(hub)
    orchestrator.inputBuffer.push({ type: "send", id: "cos-test-input", text:
      "Use the read tool on CONTRACT.md and reply with its exact first heading. Do not guess.",
      items: { model_id: "chatgpt-web-cos/default", access: "internet_client" } })
    const end = Date.now() + 610000
    while (Date.now() < end) {
      if (errors.length || finished && orchestrator.activityBuffer.value() === "") break
      await Bun.sleep(1000)
    }
    if (!finished) throw failure("wait", "COS native Session V2 did not finish", [{ directory }])
    expect(errors).toEqual([])
    await running
    const { events } = await database.page(directory, "conversation.db")
    const types = events.map(event => event.type)
    evidence.events = types
    evidence.file = join(workspace, "CONTRACT.md")
    evidence.database = join(directory, "conversation.db")
    const proof = JSON.stringify(events, (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value)
    expect(proof).toContain("read")
    expect(proof).toContain("Native COS Integration Proof")
    expect(types).toContain("content_snapshot")
  } catch (cause) {
    primary = normalize_error(cause, { source, operation: "cos_native_flow" })
  } finally {
    if (running && !finished && control) {
      try { await control.cancel() } catch (cause) { errors.push(normalize_error(cause, { source, operation: "cancel" })) }
    }
    if (running) {
      try { await running } catch (cause) { errors.push(normalize_error(cause, { source, operation: "cleanup" })) }
    }
    hub.close()
  }
  if (errors.length) throw { ...failure("cleanup", "COS native errors"), causes: [...(primary ? [primary] : []), ...errors] }
  if (primary) throw primary
  console.log("COS_NATIVE_FLOW=PASS", evidence)
}, 660000)
