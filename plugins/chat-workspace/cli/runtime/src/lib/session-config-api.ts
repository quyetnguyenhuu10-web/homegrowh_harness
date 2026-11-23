import { readFile } from "node:fs/promises"
import { parse } from "smol-toml"
import { basename, resolve } from "node:path"
import { hostError } from "../error.shared_leaf.js"
import { normalizedGuideToolPrompt } from "./context-prompt.shared_leaf.js"
import { isJsonObject } from "./json-object.shared_leaf.js"
import { installedRuntimeConfig } from "./runtime-install.shared_leaf.js"
import type { PreparedSessionConfig, SessionConfigApi } from "./session-config-api.contract.js";
import type { SessionNativeInvoker } from "./session-native.contract.js"


// Session V2 owns model/protocol/tool schema resolution. CLI only supplies
// trusted conversation identity and the fixed host-side context prompt.
export type { PreparedSessionConfig } from "./session-config-api.contract.js";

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
    || Object.hasOwn(runtime, "workspace_path")
    || typeof runtime.runtime_path !== "string"
    || typeof runtime.session_timeout_ms !== "number"
    || (runtime.filesystem_permissions !== undefined
      && (!Array.isArray(runtime.filesystem_permissions)
        || !runtime.filesystem_permissions.every((item: unknown) => isJsonObject(item)
          && Object.keys(item).sort().join(",") === "access,path"
          && typeof item.path === "string" && item.path.length > 0
          && (item.access === "read_only" || item.access === "read_write"))))
    || (runtime.network_access !== undefined && runtime.network_access !== "none"
      && runtime.network_access !== "internet_client")) return false
  if (tools.groups !== undefined) {
    for (const item of Object.values(tools.groups)) if (!Array.isArray(item)) return false
  }
  return true
}

export type { SessionConfigApi } from "./session-config-api.contract.js";

const RUNTIME_V2 = installedRuntimeConfig()
const STORAGE_CONFIG = resolve(import.meta.dir, "../../../../../../configs/conversation.toml")
const GUIDE_PROMPT = resolve(import.meta.dir, "../prompt/GUIDE_TOOL.md")

export function createSessionConfigApi(sessionRuntime: SessionNativeInvoker): SessionConfigApi {
  return {
    async build(workspace, conversationId, modelId, history, sessionCurrent) {
      // eslint-disable-next-line no-control-regex -- Reject ASCII control characters in trusted identifiers.
      if (!conversationId || conversationId.length > 160 || /[\x00-\x1f]/.test(conversationId))
        throw hostError("build_session_config", "validation_error", "Invalid trusted conversation ID for Terminal V2")
      const source = parse(await readFile(STORAGE_CONFIG, "utf8")) as {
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
      const guideToolPrompt = await readFile(GUIDE_PROMPT, "utf8")
      return {
        ...parsed,
        model: { ...parsed.model },
        repo_json_path: repoJsonPath,
        conversation: {
          ...parsed.conversation,
          terminal_owner_id: conversationId,
          conversation_db_path: resolve(dbRoot, basename(resolve(workspace)), conversationId),
          context_prompt: normalizedGuideToolPrompt(guideToolPrompt, message => {
            throw hostError("build_context_prompt", "validation_error", message)
          }),
        },
      }
    },
  }
}
