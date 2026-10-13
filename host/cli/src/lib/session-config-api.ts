import { readFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, resolve } from "node:path"

import type { HHError } from "@hh/plugin-loader"
import { buildContextPrompt } from "./context-prompt-api.js"
import { projectThinkingCurrent, projectThinkingHistory } from "../../../../plugins/session-api/src/history_policy.js"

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
    context_prompt: string
    compaction_prompt: string
  }
  tools: { definitions: unknown[]; result_timeout_ms: number }
  context: { limit_tokens: number; compact_threshold_tokens: number }
  runtime: {
    workspace_path: string
    settings_path: string
    filesystem_access: "read_only" | "read_write"
    network_access: "none" | "internet_client"
    workspace_registry_mode: "refresh" | "reconcile"
    traverse_ancestors?: boolean
    session_timeout_ms: number
  }
}

export type SessionConfigApi = {
  build(
    workspace: string,
    conversationId: string,
    modelId: string,
    history: unknown[],
    sessionCurrent: Record<string, unknown>,
    reasoningEffort?: string,
  ): Promise<PreparedSessionConfig>
}

const RUNTIME_CONFIG = resolve(import.meta.dir, "../../../../configs/runtime.toml")
const CONVERSATION_CONFIG = resolve(import.meta.dir, "../../../../configs/conversation.toml")
const WORKSPACE_ACTIVE_PROMPT = resolve(import.meta.dir, "../prompt/WORKSPACE_ACTIVE.md")
const GUIDE_TOOL_PROMPT = resolve(import.meta.dir, "../prompt/GUIDE_TOOL.md")
const MODEL_PROTOCOL_REGISTRY = resolve(import.meta.dir, "../../../../configs/model_protocol.json")

function configError(message: string, data: unknown[] = []): HHError {
  return {
    source: "cli_session_config",
    operation: "build",
    type: "configuration_error",
    message,
    data,
    causes: [],
  }
}

function objectValue(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw configError(`${field} must be an object`)
  return value as Record<string, unknown>
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw configError(`${field} must be a non-empty string`)
  return value
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw configError(`${field} must be a boolean`, [{ field, value }])
  return value
}

function integerValue(value: unknown, field: string, positive = false): number {
  if (!Number.isSafeInteger(value) || (positive ? Number(value) <= 0 : Number(value) < -1)) {
    throw configError(`${field} has an invalid integer value`, [{ field, value }])
  }
  return Number(value)
}

function configuredPath(configFile: string, value: unknown, field: string): string {
  const path = stringValue(value, field)
  return isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")
    ? path
    : resolve(dirname(configFile), path)
}

export function createSessionConfigApi(): SessionConfigApi {
  return {
    async build(workspace, conversationId, modelId, history, sessionCurrent, reasoningEffort) {
      const runtimeSource = Bun.TOML.parse(await readFile(RUNTIME_CONFIG, "utf8")) as Record<string, unknown>
      const runtime = objectValue(runtimeSource.runtime, "runtime")
      const configDirectory = configuredPath(
        RUNTIME_CONFIG,
        objectValue(runtime.config_directory, "runtime.config_directory").path,
        "runtime.config_directory.path",
      )
      const settingsPath = resolve(configDirectory, "settings.toml")
      const settings = Bun.TOML.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>
      if (!Array.isArray(settings.model)) throw configError("settings.model must be an array")
      const matches = settings.model
        .map((entry, index) => objectValue(entry, `model[${index}]`))
        .filter((entry) => entry.model_id === modelId)
      if (matches.length !== 1) throw configError(`model must resolve exactly once: ${modelId}`, [{ matches: matches.length }])
      const model = matches[0]!
      const effortList = model.reasoning_efforts === undefined ? [] : model.reasoning_efforts
      if (!Array.isArray(effortList) || effortList.some((effort) => typeof effort !== "string" || effort.length === 0)
        || new Set(effortList).size !== effortList.length) {
        throw configError("model.reasoning_efforts must be an array of unique non-empty strings")
      }
      const configuredEffort = model.reasoning_effort === undefined || model.reasoning_effort === null
        ? undefined : stringValue(model.reasoning_effort, "model.reasoning_effort")
      if (effortList.length && configuredEffort && !effortList.includes(configuredEffort)) {
        throw configError("model.reasoning_effort must be included in model.reasoning_efforts")
      }
      if (reasoningEffort !== undefined
        && (typeof reasoningEffort !== "string" || !effortList.includes(reasoningEffort))) {
        throw configError("Selected reasoning effort is not supported by model", [
          { model_id: modelId, reasoning_effort: reasoningEffort },
        ])
      }
      const includeThinking = model.include_thinking_in_history === undefined
        ? true : booleanValue(model.include_thinking_in_history, "model.include_thinking_in_history")
      const toolDefinitionsPath = configuredPath(settingsPath, settings.tool_definitions_path, "tool_definitions_path")
      const compactionPromptPath = configuredPath(settingsPath, model.compaction_prompt_path, "model.compaction_prompt_path")
      const [toolDefinitionsText, compactionPrompt, workspaceActiveTemplate, guideToolPrompt] = await Promise.all([
        readFile(toolDefinitionsPath, "utf8"),
        readFile(compactionPromptPath, "utf8"),
        readFile(WORKSPACE_ACTIVE_PROMPT, "utf8"),
        readFile(GUIDE_TOOL_PROMPT, "utf8"),
      ])
      const toolDefinitions: unknown = JSON.parse(toolDefinitionsText)
      if (!Array.isArray(toolDefinitions)) throw configError("tool_definitions_path must contain a JSON array")

      const conversationSource = Bun.TOML.parse(await readFile(CONVERSATION_CONFIG, "utf8")) as Record<string, unknown>
      const storage = objectValue(conversationSource.storage, "conversation.storage")
      const databaseRoot = configuredPath(
        CONVERSATION_CONFIG,
        storage.conversation_db_directory,
        "storage.conversation_db_directory",
      )
      const repositoryName = basename(resolve(workspace))
      if (repositoryName.length === 0) throw configError("workspace does not have a repository name", [{ workspace }])
      const repoJsonPath = resolve(databaseRoot, repositoryName, stringValue(conversationId, "conversation_id"), "repo.json")
      const repositoryFile = JSON.parse(await readFile(repoJsonPath, "utf8")) as Record<string, unknown>
      if (repositoryFile.conversation_id !== conversationId) {
        throw configError("repo.json conversation_id does not match the requested conversation", [
          { path: repoJsonPath, expected: conversationId, actual: repositoryFile.conversation_id ?? null },
        ])
      }
      const repository = objectValue(repositoryFile.repository, "repo.json.repository")
      const filesystemAccess = repository.filesystem_access
      if (filesystemAccess !== "read_only" && filesystemAccess !== "read_write") {
        throw configError("repo.json.repository.filesystem_access has an invalid value", [
          { value: filesystemAccess },
        ])
      }
      const networkAccess = repository.network_access
      if (networkAccess !== "none" && networkAccess !== "internet_client") {
        throw configError("repo.json.repository.network_access has an invalid value", [
          { value: networkAccess },
        ])
      }

      const registryMode = runtime.registry_mode
      if (registryMode !== "refresh" && registryMode !== "reconcile") {
        throw configError("runtime.registry_mode must be refresh or reconcile")
      }

      return {
        repo_json_path: repoJsonPath,
        model: {
          id: stringValue(model.model_id, "model.model_id"),
          url: stringValue(model.active_endpoint, "model.active_endpoint"),
          credential_signature: stringValue(model.credential_id, "model.credential_id"),
          ...((reasoningEffort ?? configuredEffort) === undefined
            ? {} : { reasoning_effort: reasoningEffort ?? configuredEffort }),
        },
        protocol: { registry_path: MODEL_PROTOCOL_REGISTRY, include_thinking_in_history: includeThinking },
        conversation: {
          history: projectThinkingHistory(history, includeThinking),
          current: projectThinkingCurrent(sessionCurrent, includeThinking),
          context_prompt: buildContextPrompt({
            workspacePath: workspace,
            workspaceActiveTemplate,
            guideToolPrompt,
          }),
          compaction_prompt: compactionPrompt,
        },
        tools: {
          definitions: toolDefinitions,
          result_timeout_ms: integerValue(runtime.tool_result_timeout_ms, "runtime.tool_result_timeout_ms"),
        },
        context: {
          limit_tokens: integerValue(model.context_limit, "model.context_limit", true),
          compact_threshold_tokens: integerValue(model.compact_threshold, "model.compact_threshold"),
        },
        runtime: {
          session_timeout_ms: integerValue(runtime.session_timeout_ms, "runtime.session_timeout_ms"),
          workspace_path: workspace,
          settings_path: RUNTIME_CONFIG,
          filesystem_access: filesystemAccess,
          network_access: networkAccess,
          workspace_registry_mode: registryMode,
          traverse_ancestors: true,
        },
      }
    },
  }
}
