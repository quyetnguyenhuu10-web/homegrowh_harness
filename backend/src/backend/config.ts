import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { parse } from "smol-toml"
import type { Access, ProtocolError } from "@hh/desktop-protocol/types"
import type { DesktopConfig } from "./config.contract.js"

export type { DesktopConfig } from "./config.contract.js"
/** Protocol validators are composed by the owning Public entrypoint. Config
 * never loads another owner's runtime API during filesystem validation. */
export type ConfigValidation = {
  error(operation: string, message: string, data?: unknown[]): ProtocolError
  object(value: unknown): value is Record<string, unknown>
}
export async function readConfig(input: { root: string; workspace?: string; conversationId?: string;
  runtimePath?: string; databaseRoot?: string; mcpConfigPath?: string;
  modelRegistrationGrant?: string }, validation: ConfigValidation): Promise<DesktopConfig> {
  const { error, object } = validation
  const root = resolve(input.root)
  const runtimePath = resolve(input.runtimePath ?? `${root}/configs/runtimev2.toml`)
  // Installed releases read the selected database from conversation.toml.
  // Explicit developer/test launchers may supply a database root directly.
  let databaseRoot = input.databaseRoot
  if (databaseRoot === undefined) {
    const storage = parse(await readFile(resolve(dirname(runtimePath), "conversation.toml"), "utf8")).storage
    if (!object(storage) || typeof storage.conversation_db_directory !== "string"
      || !storage.conversation_db_directory.trim())
      throw error("configuration", "conversation.toml has no database root")
    databaseRoot = storage.conversation_db_directory
  }
  const runtime = parse(await readFile(runtimePath, "utf8")).runtime
  if (!object(runtime) || !object(runtime.session_runtime_executable)
    || typeof runtime.session_runtime_executable.path !== "string") throw error("configuration", "Missing native runtime locator")
  const nativeExecutable = resolve(dirname(runtimePath), runtime.session_runtime_executable.path)

  const template = await readFile(`${root}/backend/src/prompt/WORKSPACE_ACTIVE.md`, "utf8")
  const guide = await readFile(`${root}/backend/src/prompt/GUIDE_TOOL.md`, "utf8")
  // The user's selected repository can be unrelated to the installed app.
  // Give the agent the actual, Host-owned extension package root rather than
  // assuming a development checkout or relying on the current working dir.
  const extensionRoot = resolve(root, "plugins")
  const extensionSkill = resolve(root, "skill/add_plugin/SKILL.md")
  const extensionLocation = [
    "Extension packages belong to the Host application, not the active repository.",
    `Extension package directory: ${JSON.stringify(extensionRoot)}.`,
    `Before creating/deploying one, read ${JSON.stringify(extensionSkill)}.`,
    "RequestWorkspaceAccess is required before writing outside approved Session paths;",
    "ExtensionDeploy also requires separate explicit Host approval.",
  ].join(" ")
  return {
    root, runtimePath, mcpConfigPath: resolve(input.mcpConfigPath ?? `${root}/configs/mcp.toml`),
    ...(input.modelRegistrationGrant ? { modelRegistrationGrant: input.modelRegistrationGrant } : {}),
    workspace: resolve(input.workspace ?? root), conversationId: input.conversationId ?? "auto",
    databaseRoot: resolve(databaseRoot),
    protocolPath: resolve(root, "configs/model_protocol.json"),
    nativeExecutable,
    context: workspace => `${template.replaceAll("{{WORKSPACE_PATH}}", JSON.stringify(workspace)).trimEnd()}\n\n${guide.trim()}\n\n${extensionLocation}`,
  }
}
export async function accessOptions(runtimePath: string, validation: ConfigValidation): Promise<Access[]> {
  const { error, object } = validation
  const config = parse(await readFile(runtimePath, "utf8"))
  if (config.version !== 2 || !object(config.permissions) || !Array.isArray(config.permissions.network_access))
    throw error("configuration", "runtimev2 requires network_access choices")
  const networks = config.permissions.network_access
  const isNetwork = (value: unknown): value is "none" | "internet_client" => value === "none" || value === "internet_client"
  if (!networks.length || new Set(networks).size !== networks.length || !networks.every(isNetwork))
    throw error("configuration", "Invalid network_access choices")
  return networks.map(network => ({ id: network, filesystem_access: "read_write",
    network_access: network === "none" ? "none" : "internet_client" }))
}
/** Resolve an explicit protocol ID; endpoint URLs never select protocol or vendor. */
export function tokenProfile(registry: unknown, protocolId: string,
  validation: ConfigValidation): { vendor: string; endpoint: string } {
  const { error, object } = validation
  if (!object(registry) || !object(registry.protocols))
    throw error("token_profile", "Invalid protocol registry")
  const protocol = registry.protocols[protocolId]
  if (!object(protocol) || typeof protocol.transport_provider !== "string" || !object(protocol.request)
    || typeof protocol.request.endpoint !== "string") throw error("token_profile", "Unknown or invalid protocol ID",
      [{ protocolId }])
  return { vendor: protocol.transport_provider, endpoint: protocol.request.endpoint }
}

