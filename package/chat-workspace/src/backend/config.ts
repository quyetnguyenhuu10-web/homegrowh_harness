import { copyFile, readFile, writeFile } from "node:fs/promises"
import { constants } from "node:fs"
import { dirname, resolve } from "node:path"
import { parse } from "smol-toml"
import { error, object, type Access } from "../protocol.public.js"

export type DesktopConfig = {
  root: string; workspace: string; conversationId: string; databaseRoot: string
  runtimePath: string; protocolPath: string; nativeExecutable: string
  mcpConfigPath?: string
  modelRegistrationGrant?: string
  context(workspace: string): string
}

/** Native CMake normally seeds the installed model catalog. A Desktop-only
 * build/start must also work when its runtimev2.toml exists but settings.toml
 * has not been installed yet. Never replace an existing user catalog. */
async function seedInstalledModelSettings(root: string, runtimePath: string, nativePath: string) {
  const configDirectory = dirname(runtimePath)
  const settingsPath = resolve(configDirectory, "settings.toml")
  try {
    await readFile(settingsPath)
    return
  } catch (cause) {
    if (!object(cause) || cause.code !== "ENOENT") throw cause
  }

  const toPortablePath = (path: string) => resolve(path).replaceAll("\\", "/")
  const original = await readFile(resolve(root, "configs/settings.toml"), "utf8")
  const prepared = original
    .replaceAll(toPortablePath(resolve(root, "COMPACTION.md")),
      toPortablePath(resolve(configDirectory, "COMPACTION.md")))
    .replaceAll(toPortablePath(resolve(root, "package/tools/src/tool_groups/standard.json")),
      toPortablePath(resolve(dirname(nativePath), "tool_runtime_tools/src/tool_groups/standard.json")))
  try {
    await writeFile(settingsPath, prepared, { flag: "wx" })
  } catch (cause) {
    if (!object(cause) || cause.code !== "EEXIST") throw cause
  }
  try {
    await copyFile(resolve(root, "COMPACTION.md"), resolve(configDirectory, "COMPACTION.md"), constants.COPYFILE_EXCL)
  } catch (cause) {
    if (!object(cause) || cause.code !== "EEXIST") throw cause
  }
}

export async function readConfig(input: { root: string; workspace?: string; conversationId?: string;
  runtimePath?: string; databaseRoot?: string; mcpConfigPath?: string;
  modelRegistrationGrant?: string }): Promise<DesktopConfig> {
  const root = resolve(input.root)
  const installedRuntime = process.platform === "win32" && (process.env.LOCALAPPDATA || process.env.HH_EXECUTABLE_DIR)
    ? resolve(process.env.HH_EXECUTABLE_DIR ?? resolve(process.env.LOCALAPPDATA!,
      "Programs/Homegrowh Harness/bin"), "../configs/runtimev2.toml")
    : undefined
  const runtimePath = resolve(input.runtimePath ?? installedRuntime ?? `${root}/configs/runtimev2.toml`)
  const storage = parse(await readFile(`${root}/configs/conversation.toml`, "utf8")).storage
  if (!object(storage) || typeof storage.conversation_db_directory !== "string")
    throw error("configuration", "conversation.toml has no database root")
  const runtime = parse(await readFile(runtimePath, "utf8")).runtime
  if (!object(runtime) || !object(runtime.session_runtime_executable)
    || typeof runtime.session_runtime_executable.path !== "string") throw error("configuration", "Missing native runtime locator")
  const nativeExecutable = resolve(dirname(runtimePath), runtime.session_runtime_executable.path)
  // Only repair the canonical auto-selected installation. Explicit config
  // paths are user-owned and must never be implicitly populated.
  if (input.runtimePath === undefined && installedRuntime !== undefined)
    await seedInstalledModelSettings(root, runtimePath, nativeExecutable)
  const template = await readFile(`${root}/package/chat-workspace/src/prompt/WORKSPACE_ACTIVE.md`, "utf8")
  const guide = await readFile(`${root}/package/chat-workspace/src/prompt/GUIDE_TOOL.md`, "utf8")
  return {
    root, runtimePath, mcpConfigPath: resolve(input.mcpConfigPath ?? `${root}/configs/mcp.toml`),
    ...(input.modelRegistrationGrant ? { modelRegistrationGrant: input.modelRegistrationGrant } : {}),
    workspace: resolve(input.workspace ?? root), conversationId: input.conversationId ?? "auto",
    databaseRoot: resolve(input.databaseRoot ?? storage.conversation_db_directory),
    protocolPath: resolve(root, "configs/model_protocol.json"),
    nativeExecutable,
    context: workspace => `${template.replaceAll("{{WORKSPACE_PATH}}", JSON.stringify(workspace)).trimEnd()}\n\n${guide.trim()}`,
  }
}
export async function accessOptions(runtimePath: string): Promise<Access[]> {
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
/** Resolve the SAME explicit URL route the native Session uses. No provider guessing. */
export function tokenProfile(registry: unknown, urlText: string): { vendor: string; endpoint: string } {
  if (!object(registry) || !Array.isArray(registry.routes) || !object(registry.protocols))
    throw error("token_profile", "Invalid protocol registry")
  const url = new URL(urlText)
  const routes = registry.routes.filter((route: unknown) => object(route)
    && (route.url === url.href || route.host === url.hostname && typeof route.suffix === "string" && url.pathname.endsWith(route.suffix)))
  const route: unknown = routes[0]
  if (routes.length !== 1 || !object(route) || typeof route.protocol !== "string")
    throw error("token_profile", "Model URL must select exactly one native protocol route", [{ url: url.href }])
  const protocol = registry.protocols[route.protocol]
  if (!object(protocol) || typeof protocol.transport_provider !== "string" || !object(protocol.request)
    || typeof protocol.request.endpoint !== "string") throw error("token_profile", "Protocol has no token profile")
  return { vendor: protocol.transport_provider, endpoint: protocol.request.endpoint }
}
