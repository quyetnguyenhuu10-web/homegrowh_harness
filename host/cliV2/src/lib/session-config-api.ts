import { readFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import type { HHError } from "../../../../package/error_contract/error.mjs"
import { hostError } from "../error.js"
import { buildContextPrompt } from "./context-prompt-api.js"
import { configuredRemotePluginRegistry, type RemotePluginRegistry, type RemotePluginHandle } from "./plugin-hub-client.js"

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

export type SessionConfigApi = {
  build(
    workspace: string, conversationId: string, modelId: string,
    history: unknown[], sessionCurrent: Record<string, unknown>,
    reasoningEffort?: string,
  ): Promise<PreparedSessionConfig>
}

const SESSION_CAPABILITY = "session.runtime"
const RUNTIME_V2 = resolve(import.meta.dir, "../../../../configs/runtimev2.toml")
const STORAGE_CONFIG = resolve(import.meta.dir, "../../../../configs/conversation.toml")
const WORKSPACE_PROMPT = resolve(import.meta.dir, "../prompt/WORKSPACE_ACTIVE.md")
const GUIDE_PROMPT = resolve(import.meta.dir, "../prompt/GUIDE_TOOL.md")

export function createSessionConfigApi(registry?: RemotePluginRegistry): SessionConfigApi {
  let pluginPromise: Promise<RemotePluginHandle> | null = null
  async function plugin(): Promise<RemotePluginHandle> {
    pluginPromise ??= (async () => {
      const result = await (registry ?? configuredRemotePluginRegistry()).resolve(SESSION_CAPABILITY)
      if (result.error) throw result.error
      return result.value
    })()
    return pluginPromise
  }
  return {
    async build(workspace, conversationId, modelId, history, sessionCurrent) {
      if (!conversationId || conversationId.length > 160 || /[\x00-\x1f]/.test(conversationId))
        throw hostError("build_session_config", "validation_error", "Invalid trusted conversation ID for Terminal V2")
      const source = Bun.TOML.parse(await readFile(STORAGE_CONFIG, "utf8")) as {
        storage?: { conversation_db_directory?: string }
      }
      const dbRoot = source.storage?.conversation_db_directory
      if (!dbRoot) throw hostError("build_session_config", "configuration_error", "Conversation database root is not configured", [{ path: STORAGE_CONFIG }])
      const repoJsonPath = resolve(dbRoot, basename(resolve(workspace)), conversationId, "repo.json")
      const handle = await plugin()
      const response = await handle.invoke("build_session_config", {
        workspace_path: workspace,
        runtime_config_path: RUNTIME_V2,
        model_id: modelId,
        history,
        session_current: sessionCurrent,
        terminal_owner_id: conversationId,
        conversation_db_path: resolve(dbRoot, basename(resolve(workspace)), conversationId),
      })
      if (response.error) throw response.error
      const parsed = response.value as Omit<PreparedSessionConfig, "repo_json_path"> | null
      if (!parsed) throw hostError("build_session_config", "protocol_error", "Session V2 returned no config")
      const [workspaceActiveTemplate, guideToolPrompt] = await Promise.all([
        readFile(WORKSPACE_PROMPT, "utf8"), readFile(GUIDE_PROMPT, "utf8"),
      ])
      return {
        ...parsed,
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
