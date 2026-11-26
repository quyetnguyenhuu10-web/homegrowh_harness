import { resolve } from "node:path"
import type { DesktopRequest, Result } from "@hh/desktop-protocol/types"
import type { WorkspaceEntry, WorkspaceLaunch, DesktopHostWorkspaceRuntimeDependencies } from "./desktop_host.workspace_runtime.contract.js"

export type { WorkspaceEntry, WorkspaceLaunch, DesktopHostWorkspaceRuntimeDependencies } from "./desktop_host.workspace_runtime.contract.js"

/** Desktop operates the renderer supplied by its configured Chat service. */
export function createDesktopHostWorkspaceRuntime<Handle extends {
  manifest: { id: string; capabilities?: { provides: readonly { capability: string }[] } }
}>({
  root, argument, loadWorkspacePlugin, invoke, resultError, protocol,
}: DesktopHostWorkspaceRuntimeDependencies & {
  loadWorkspacePlugin: (manifestPath: string) => Promise<Handle>
  invoke: (handle: Handle, name: string, input: Record<string, unknown>) => Promise<unknown>
  resultError: (cause: unknown, operation: string) => Result
  protocol: {
    error(operation: string, message: string, data?: unknown[]): unknown
    object(value: unknown): value is Record<string, unknown>
  }
}) {
  const { error, object } = protocol
  let chatUrl: URL | undefined
  const configurationError = (message: string) => error("workspace_config", message)
  const configuredChat = (): URL => {
    const input = argument("--chat-model-url") ?? process.env.HH_DESKTOP_CHAT_MODELS_URL
    if (!input) throw configurationError("Missing --chat-model-url")
    let value: URL
    try { value = new URL(input) }
    catch { throw configurationError("Invalid Chat endpoint") }
    if (value.protocol !== "http:" || value.hostname !== "127.0.0.1"
      || !value.port || value.pathname !== "/v1/models" || value.search || value.hash
      || value.username || value.password)
      throw configurationError("Chat control must use http://127.0.0.1:<port>/v1/models")
    return value
  }

  async function sendChat(request: DesktopRequest): Promise<Result> {
    if (!chatUrl) return resultError(configurationError("Chat endpoint has not been configured"), "workspace")
    try {
      const url = request.method.startsWith("models_") ? chatUrl : new URL("/v1/chat/requests", chatUrl)
      const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request }), signal: AbortSignal.timeout(15000),
      })
      const result: unknown = await response.json()
      if (!object(result) || !("error" in result) || !("value" in result))
        throw error("workspace", "Chat returned an invalid Result")
      if (!response.ok && result.error === null)
        throw error("workspace", "Chat rejected the request", [{ status: response.status }])
      return result as Result
    } catch (cause) { return resultError(cause, "workspace") }
  }

  async function launchWorkspace(): Promise<WorkspaceLaunch> {
    const endpoint = configuredChat()
    const plugin = await loadWorkspacePlugin(resolve(root, "plugins/chat-workspace/plugin.json"))
    if (plugin.manifest.id !== "chat-workspace" ||
      !plugin.manifest.capabilities?.provides.some(item => item.capability === "workspace.chat"))
      throw error("workspace_resolve", "Chat Workspace manifest identity mismatch")
    const descriptor = await invoke(plugin, "describe", {})
    if (!object(descriptor) || descriptor.pluginId !== plugin.manifest.id
      || descriptor.runtimeEntry !== "dist/backend/workspace_service.mjs"
      || descriptor.rendererEntry !== "dist/desktop/index.html"
      || typeof descriptor.embeddedScript !== "string"
      || !/^[a-zA-Z0-9_-]+\.js$/.test(descriptor.embeddedScript)
      || typeof descriptor.embeddedStyle !== "string"
      || !/^[a-zA-Z0-9_-]+\.css$/.test(descriptor.embeddedStyle))
      throw error("workspace_resolve", "Chat Workspace plugin descriptor is invalid")

    const url = new URL("/chat/index.html", endpoint).href
    chatUrl = endpoint
    const entry: WorkspaceEntry = { pluginId: descriptor.pluginId, url,
      embeddedScript: descriptor.embeddedScript, embeddedStyle: descriptor.embeddedStyle }
    return { url, entry, async close() { chatUrl = undefined } }
  }

  return { launchWorkspace, sendChat }
}
