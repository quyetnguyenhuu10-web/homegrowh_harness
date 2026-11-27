import { readFile, writeFile, rename, rm } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { parse, stringify } from "smol-toml"
import { loadTunnelConfig, startTunnel, stopTunnel, statusTunnel, tunnelClient } from "./tunnel.ts"
import { loadConfig } from "./config.ts"
import { createRepositoryManager, type RepoProfile } from "./extension_state.ts"
import { openManagerPanel, closeManagerPanel } from "./extension_panel.ts"
import { managerError } from "./extension_error.ts"

// Build output lives at <plugin>/dist/plugin.mjs. All package paths are relative
// to that deployed package, never to a development checkout or process cwd.
const root = fileURLToPath(new URL("../", import.meta.url))
const errors: ReturnType<typeof managerError>[] = []
const instances = new Map<string, Awaited<ReturnType<typeof openManagerPanel>>>()
let ownedTunnel: ReturnType<typeof loadTunnelConfig> | undefined
function remember(operation: string, cause: unknown) {
  const error = managerError(operation, cause)
  errors.push(error); if (errors.length > 50) errors.shift()
  return error
}
const tunnel = () => loadTunnelConfig(resolve(root, "tunnel.toml"))
async function start(profile: RepoProfile) {
  const config = tunnel()
  loadConfig(config.serverConfig)
  const source = parse(await readFile(config.serverConfig, "utf8")) as {
    server: Record<string, string>; permissions: Record<string, unknown>;
    mcpServers?: Record<string, { cwd?: string }>;
  }
  // Preserve the original permissions and downstream table verbatim semantically.
  // Only workspace changes; resolve original relative paths before materializing.
  source.server = { ...source.server, workspace: profile.path, transport: "stdio" }
  for (const [key, fallback] of Object.entries({ native_runner: "native-mcp-runner.exe", computer_executable: "native-mcp-computer.exe", node: process.execPath,
    tool_host: "../../executable/tool_runtime_tools/src/_runtime/tool_host_operation.public.js" }))
    source.server[key] = resolve(dirname(config.serverConfig), source.server[key] ?? fallback)
  if (source.server.native_terminal_launcher) source.server.native_terminal_launcher = resolve(dirname(config.serverConfig), source.server.native_terminal_launcher)
  for (const peer of Object.values(source.mcpServers ?? {}))
    if (peer.cwd) peer.cwd = resolve(dirname(config.serverConfig), peer.cwd)
  const runtime = resolve(process.cwd(), "extension.runtime.toml")
  const temporary = resolve(process.cwd(), "extension.runtime." + randomUUID() + ".toml")
  try {
    await writeFile(temporary, stringify(source), { flag: "wx", mode: 0o600 })
    loadConfig(temporary) // Validate the complete policy/peer config before replacing.
    await rename(temporary, runtime)
  } finally { await rm(temporary, { force: true }) }
  const active = { ...config, serverConfig: runtime, node: source.server.node }
  const client = tunnelClient(active)
  const result = await startTunnel(active, { client: { ...client, connect(tunnelId, keyFile) {
    // Own only the connection we actually requested, never an existing runtime
    // observed during a concurrent external startup. Partial connect stays stoppable.
    ownedTunnel = active
    client.connect(tunnelId, keyFile)
  } } })
  if (result.unchanged) throw new Error("Native MCP đã được bật bên ngoài extension. Tắt rồi bật lại để áp dụng repo đang chọn.")
}
const manager = createRepositoryManager({ stateFile: resolve(process.cwd(), "extension.repositories.json"),
  async initial() { return { path: loadConfig(tunnel().serverConfig).workspace } },
  status: () => ({ ...statusTunnel(tunnel()), managedByExtension: !!ownedTunnel }), start,
  stop() { stopTunnel(ownedTunnel ?? tunnel()); ownedTunnel = undefined },
})
process.once("exit", () => {
  if (!ownedTunnel) return
  try { stopTunnel(ownedTunnel) } catch (cause) { console.error(JSON.stringify(remember("shutdown", cause))) }
})
export const application = {
  async shutdown() {
    for (const [id,panel] of instances) { await closeManagerPanel(panel); instances.delete(id) }
    if (ownedTunnel) { stopTunnel(ownedTunnel); ownedTunnel = undefined }
  },
  async request(operation: string, input: unknown = {}) {
    if (operation === "get_error") return errors.splice(0)
    try {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Plugin input must be an object")
      if (operation === "describe") return { pluginId: "native-mcp", entry: "panel.html" }
      if (operation === "open") {
        if (!("instanceId" in input) || typeof input.instanceId !== "string" || !input.instanceId || instances.has(input.instanceId)) throw new TypeError("Invalid or duplicate panel instance")
        if (!("rendererOrigin" in input) || typeof input.rendererOrigin !== "string") throw new TypeError("Missing renderer origin")
        const panel = await openManagerPanel(input.rendererOrigin, { assets: new URL("./", import.meta.url), command: (action, value) => manager.command(action, value), error: remember })
        instances.set(input.instanceId, panel)
        return { ready: true, url: panel.url }
      }
      if (operation === "close") {
        if (!("instanceId" in input) || typeof input.instanceId !== "string") throw new TypeError("Missing instanceId")
        const panel = instances.get(input.instanceId)
        if (panel) { await closeManagerPanel(panel); instances.delete(input.instanceId) }
        return { closed: true }
      }
      if (operation === "uninstall") {
        // Uninstall is an explicit stop, including a previously connected native alias.
        await manager.command("disable")
        for (const [id, panel] of instances) { await closeManagerPanel(panel); instances.delete(id) }
        return { uninstalled: true, message: "Native MCP đã tắt. Danh sách repo và cấu hình được giữ lại." }
      }
      throw new TypeError("Unknown Native MCP extension API")
    } catch (cause) { return { value: null, error: remember(operation, cause) } }
  },
}


// Standalone app entry: concrete local lifecycle functions, not RPC.
export function openApplicationPanel(input: unknown) { return application.request("open", input); }
export function closeApplicationPanel(instanceId: string) { return application.request("close", {instanceId}); }
export function stopApplication() { return application.shutdown(); }
