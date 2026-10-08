import { readFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, resolve } from "node:path"

import type { HHError } from "@hh/plugin-loader"

export type PreparedSessionConfig = {
  repo_json_path: string
  credential_signature: string
  history: unknown[]
  session_current: Record<string, unknown>
  tool_definitions: unknown[]
  provider: string
  endpoint: string
  model_id: string
  context_limit: number
  compact_threshold: number
  tool_result_timeout_ms: number
  session_timeout_ms: number
  compaction_prompt: string
  workspace_path: string
  settings_path: string
  filesystem_access: "read_only" | "read_write"
  network_access: "none" | "internet_client"
  workspace_registry_mode: "refresh" | "reconcile"
}

export type SessionConfigApi = {
  build(
    workspace: string,
    conversationId: string,
    modelId: string,
    history: unknown[],
    sessionCurrent: Record<string, unknown>,
  ): Promise<PreparedSessionConfig>
}

const RUNTIME_CONFIG = resolve(import.meta.dir, "../../../../configs/runtime.toml")
const CONVERSATION_CONFIG = resolve(import.meta.dir, "../../../../configs/conversation.toml")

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
    async build(workspace, conversationId, modelId, history, sessionCurrent) {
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
      const sessionProvider = sessionCurrent.provider
      if (typeof sessionProvider !== "string" || sessionProvider !== model.provider) {
        throw configError("session_current provider does not match the persisted model", [{
          model_id: modelId,
          session_current_provider: sessionProvider ?? null,
          model_provider: model.provider ?? null,
        }])
      }

      const toolDefinitionsPath = configuredPath(settingsPath, settings.tool_definitions_path, "tool_definitions_path")
      const compactionPromptPath = configuredPath(settingsPath, model.compaction_prompt_path, "model.compaction_prompt_path")
      const [toolDefinitionsText, compactionPrompt] = await Promise.all([
        readFile(toolDefinitionsPath, "utf8"),
        readFile(compactionPromptPath, "utf8"),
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
        credential_signature: stringValue(model.credential_id, "model.credential_id"),
        history,
        session_current: sessionCurrent,
        tool_definitions: toolDefinitions,
        provider: stringValue(model.provider, "model.provider"),
        endpoint: stringValue(model.endpoint, "model.endpoint"),
        model_id: stringValue(model.model_id, "model.model_id"),
        context_limit: integerValue(model.context_limit, "model.context_limit", true),
        compact_threshold: integerValue(model.compact_threshold, "model.compact_threshold"),
        tool_result_timeout_ms: integerValue(runtime.tool_result_timeout_ms, "runtime.tool_result_timeout_ms"),
        session_timeout_ms: integerValue(runtime.session_timeout_ms, "runtime.session_timeout_ms"),
        compaction_prompt: compactionPrompt,
        workspace_path: workspace,
        settings_path: RUNTIME_CONFIG,
        filesystem_access: filesystemAccess,
        network_access: networkAccess,
        workspace_registry_mode: registryMode,
      }
    },
  }
}
