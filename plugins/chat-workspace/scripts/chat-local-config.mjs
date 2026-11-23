/** Local-only Chat installation resolver. No Root RPC value is a filesystem
 * capability: runtime, native executable, protocols and Chat storage live on
 * the Chat machine, including when Root is served remotely over HTTPS. */
import { existsSync } from "node:fs"
import { lstat, mkdir, readFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { parse } from "smol-toml"

const fault = (message, data = []) => ({
  source: "chat_workspace", operation: "chat_local_config",
  type: "configuration_error", message, data, causes: [],
})
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value)
const localPath = (value, label) => {
  if (typeof value !== "string" || !value || !isAbsolute(value) || value.includes("\0"))
    throw fault("Expected an absolute local " + label)
  return resolve(value)
}
const configFile = async (value, label) => {
  const path = localPath(value, label)
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink())
    throw fault("Chat " + label + " must be a regular local file", [{ path }])
  return path
}

export function discoverChatAppRoot(entrypoint = process.argv[1], env = process.env) {
  if (env.HH_CHAT_APP_ROOT !== undefined) return localPath(env.HH_CHAT_APP_ROOT, "application root")
  let directory = dirname(localPath(entrypoint, "service entrypoint"))
  for (let depth = 0; depth < 9; depth++) {
    if (existsSync(join(directory, "configs/chat-workspace.toml"))
      && existsSync(join(directory, "configs/runtimev2.toml")))
      return directory
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  throw fault("Chat app root cannot be discovered from the local service executable; set HH_CHAT_APP_ROOT")
}

export async function resolveChatLocalConfig({ entrypoint = process.argv[1],
  env = process.env } = {}) {
  const appRoot = discoverChatAppRoot(entrypoint, env)
  const workspaceConfigPath = await configFile(join(appRoot, "configs/chat-workspace.toml"),
    "workspace configuration")
  const config = parse(await readFile(workspaceConfigPath, "utf8"))
  if (!isRecord(config) || !isRecord(config.storage)
    || typeof config.storage.workspace_db_directory !== "string"
    || !config.storage.workspace_db_directory.trim())
    throw fault("Chat configuration lacks storage.workspace_db_directory")
  const workspaceRoot = env.HH_CHAT_WORKSPACE_ROOT !== undefined
    ? localPath(env.HH_CHAT_WORKSPACE_ROOT, "Workspace metadata root")
    : resolve(dirname(workspaceConfigPath), config.storage.workspace_db_directory)
  const runtimePath = await configFile(env.HH_CHAT_RUNTIME_PATH
    ?? join(appRoot, "configs/runtimev2.toml"), "runtime configuration")
  const runtime = parse(await readFile(runtimePath, "utf8"))
  if (!isRecord(runtime) || runtime.version !== 2 || !isRecord(runtime.runtime)
    || !isRecord(runtime.runtime.tool_runtime_executable))
    throw fault("Chat runtimev2 configuration has no local tool runtime executable")
  const nativePath = runtime.runtime.tool_runtime_executable.path
  if (typeof nativePath !== "string" || !nativePath.trim() || nativePath.includes("\0"))
    throw fault("Chat runtime has an invalid tool executable locator")
  const nativeExecutable = await configFile(env.HH_CHAT_NATIVE_EXECUTABLE
    ?? resolve(dirname(runtimePath), nativePath), "native executable")
  const protocolPath = await configFile(env.HH_CHAT_PROTOCOL_PATH
    ?? join(appRoot, "configs/model_protocol.json"), "model protocol configuration")
  const mcpConfigPath = env.HH_CHAT_MCP_CONFIG_PATH === undefined
    ? join(appRoot, "configs/mcp.toml")
    : localPath(env.HH_CHAT_MCP_CONFIG_PATH, "MCP configuration")
  let protocols
  try { protocols = JSON.parse(await readFile(protocolPath, "utf8")) }
  catch (cause) { throw fault("Invalid Chat-local model protocol JSON", [{ protocolPath, cause: String(cause) }]) }
  if (!isRecord(protocols) || !isRecord(protocols.protocols))
    throw fault("Chat-local model protocol registry is invalid")
  const startup = isRecord(config.startup) ? config.startup : {}
  const selected = env.HH_CHAT_INITIAL_REPOSITORY ?? startup.initial_repository_path
  if (selected !== undefined && (typeof selected !== "string"
    || !selected.trim() || selected.includes("\0")))
    throw fault("Invalid Chat-local initial repository selection")
  const initialRepositoryPath = selected === undefined ? undefined
    : isAbsolute(selected) ? resolve(localPath(selected, "initial repository"))
      : resolve(dirname(workspaceConfigPath), selected)
  if (initialRepositoryPath) {
    const info = await lstat(initialRepositoryPath)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw fault("Initial Chat repository must be a real local directory",
        [{ initialRepositoryPath }])
  }
  const initialConversationId = env.HH_CHAT_INITIAL_CONVERSATION_ID
    ?? startup.initial_conversation_id ?? "auto"
  if (typeof initialConversationId !== "string"
    || !/^(auto|new|[A-Za-z0-9][A-Za-z0-9_-]{0,159})$/.test(initialConversationId))
    throw fault("Invalid Chat-local initial conversation identity")
  await mkdir(workspaceRoot, { recursive: true })
  const workspaceInfo = await lstat(workspaceRoot)
  if (!workspaceInfo.isDirectory() || workspaceInfo.isSymbolicLink())
    throw fault("Chat Workspace metadata root must be a real local directory", [{ workspaceRoot }])
  return { appRoot, workspaceConfigPath, workspaceRoot,
    runtimePath, nativeExecutable, protocolPath, mcpConfigPath, protocols,
    initialRepositoryPath, initialConversationId }
}
