import { readFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { hostError } from "../error.js"
import { buildContextPrompt } from "./context-prompt-api.js"
import { sessionRuntime } from "../../../../../../lib/session-runtime-v2/dist/index.js"
import { isJsonObject } from "./json-object.js"
import { bindCosEndpoint } from "./cos-endpoint.js"
import { installedRuntimeConfig } from "./runtime-install.js"

// Session V2 owns model/protocol/tool schema resolution. CLI only supplies
// trusted conversation identity and the fixed host-side context prompt.
export type PreparedSessionConfig = {
  repo_json_path: string
  model: {
    id: string
    url: string
    credential_signature: string
    reasoning_effort?: string
  }
  protocol: { registry_path: string; include_thinking_in_history?: boolean }
  conversation: {
    history: unknown[]
    current: Record<string, unknown>
    compaction_prompt: string
    context_prompt?: string
    terminal_owner_id: string
    conversation_db_path: string
  }
  tools: { definitions: unknown[]; groups?: Record<string, unknown[]>; result_timeout_ms: number }
  context: { limit_tokens: number; compact_threshold_tokens: number }
  runtime: { workspace_path: string; runtime_path: string; session_timeout_ms: number;
    network_access?: "none" | "internet_client" }
}

function isPreparedSessionConfig(value: unknown): value is Omit<PreparedSessionConfig, "repo_json_path"> {
  if (!isJsonObject(value) || !isJsonObject(value.model)
    || !isJsonObject(value.protocol) || !isJsonObject(value.conversation)
    || !isJsonObject(value.tools) || !isJsonObject(value.context)
    || !isJsonObject(value.runtime)) return false
  const { model, protocol, conversation, tools, context, runtime } = value
  if (typeof model.id !== "string" || typeof model.url !== "string"
    || typeof model.credential_signature !== "string"
    || (model.reasoning_effort !== undefined && typeof model.reasoning_effort !== "string")
    || typeof protocol.registry_path !== "string"
    || (protocol.include_thinking_in_history !== undefined
      && typeof protocol.include_thinking_in_history !== "boolean")
    || !Array.isArray(conversation.history) || !isJsonObject(conversation.current)
    || typeof conversation.compaction_prompt !== "string"
    || typeof conversation.terminal_owner_id !== "string"
    || typeof conversation.conversation_db_path !== "string"
    || (conversation.context_prompt !== undefined && typeof conversation.context_prompt !== "string")
    || !Array.isArray(tools.definitions) || typeof tools.result_timeout_ms !== "number"
    || (tools.groups !== undefined && !isJsonObject(tools.groups))
    || typeof context.limit_tokens !== "number"
    || typeof context.compact_threshold_tokens !== "number"
    || typeof runtime.workspace_path !== "string" || typeof runtime.runtime_path !== "string"
    || typeof runtime.session_timeout_ms !== "number"
    || (runtime.network_access !== undefined && runtime.network_access !== "none"
      && runtime.network_access !== "internet_client")) return false
  if (tools.groups !== undefined) {
    for (const item of Object.values(tools.groups)) if (!Array.isArray(item)) return false
  }
  return true
}

export type SessionConfigApi = {
  build(
    workspace: string, conversationId: string, modelId: string,
    history: unknown[], sessionCurrent: Record<string, unknown>,
    reasoningEffort?: string,
  ): Promise<PreparedSessionConfig>
}

const RUNTIME_V2 = installedRuntimeConfig()
const STORAGE_CONFIG = resolve(import.meta.dir, "../../../../../../configs/conversation.toml")
const WORKSPACE_PROMPT = resolve(import.meta.dir, "../prompt/WORKSPACE_ACTIVE.md")
const GUIDE_PROMPT = resolve(import.meta.dir, "../prompt/GUIDE_TOOL.md")

export function createSessionConfigApi(): SessionConfigApi {
  return {
    async build(workspace, conversationId, modelId, history, sessionCurrent) {
      // eslint-disable-next-line no-control-regex -- Reject ASCII control characters in trusted identifiers.
      if (!conversationId || conversationId.length > 160 || /[\x00-\x1f]/.test(conversationId))
        throw hostError("build_session_config", "validation_error", "Invalid trusted conversation ID for Terminal V2")
      const source = Bun.TOML.parse(await readFile(STORAGE_CONFIG, "utf8")) as {
        storage?: { conversation_db_directory?: string }
      }
      const dbRoot = source.storage?.conversation_db_directory
      if (!dbRoot) throw hostError("build_session_config", "configuration_error", "Conversation database root is not configured", [{ path: STORAGE_CONFIG }])
      const repoJsonPath = resolve(dbRoot, basename(resolve(workspace)), conversationId, "repo.json")
      const response = await sessionRuntime.invoke("build_session_config", {
        workspace_path: workspace,
        runtime_config_path: RUNTIME_V2,
        model_id: modelId,
        history,
        session_current: sessionCurrent,
        terminal_owner_id: conversationId,
        conversation_db_path: resolve(dbRoot, basename(resolve(workspace)), conversationId),
      })
      if (response.error) throw response.error
      const parsed = response.value
      if (!isPreparedSessionConfig(parsed))
        throw hostError("build_session_config", "protocol_error", "Session V2 returned an invalid config")
      const [workspaceActiveTemplate, guideToolPrompt] = await Promise.all([
        readFile(WORKSPACE_PROMPT, "utf8"), readFile(GUIDE_PROMPT, "utf8"),
      ])
      return {
        ...parsed,
        model: { ...parsed.model,
          url: bindCosEndpoint(parsed.model.url, modelId, conversationId) },
        repo_json_path: repoJsonPath,
        conversation: {
          ...parsed.conversation,
          terminal_owner_id: conversationId,
          conversation_db_path: resolve(dbRoot, basename(resolve(workspace)), conversationId),
          context_prompt: buildContextPrompt({
            workspacePath: workspace,
            workspaceActiveTemplate,
            guideToolPrompt,
          }),
        },
      }
    },
  }
}
