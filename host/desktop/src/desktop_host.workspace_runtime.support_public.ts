import { spawn } from "node:child_process"
import { resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { PluginRegistry } from "../../../package/plugin/src/index.js"
import type { PluginHandle } from "../../../package/plugin/src/plugin.js"
import { error, object, type DesktopRequest, type Result } from "./desktop_protocol.public.js"

export type WorkspaceEntry = {
  pluginId: string
  url: string
  embeddedScript: string
  embeddedStyle: string
}

export type WorkspaceLaunch = {
  url: string
  entry: WorkspaceEntry
  close(): Promise<void>
}

export type DesktopHostWorkspaceRuntimeDependencies = {
  root: string
  argument: (key: string) => string | undefined
  modelRegistrationGrant: string
  getExtensionAgentControl: () => { url: string; secret: string } | null
  getChatUrl: () => string
}

/** Host owns the built-in Chat Workspace child and its HTTP request boundary. */
export function createDesktopHostWorkspaceRuntime({
  root, argument, modelRegistrationGrant, getExtensionAgentControl, getChatUrl,
}: DesktopHostWorkspaceRuntimeDependencies) {
  const resultError = (cause: unknown, operation: string): Result => ({
    value: null, error: normalize_error(cause, { source: "desktop", operation }),
  })

  async function resolveWorkspacePlugin(): Promise<PluginHandle> {
    const manifestPath = resolve(root, "plugins/chat-workspace/plugin.json")
    const loader = new PluginRegistry()
    const loaded = await loader.load(manifestPath)
    if (loaded.error !== null) throw loaded.error
    if (loaded.value.manifest.id !== "chat-workspace" ||
      !loaded.value.manifest.capabilities?.provides.some(item => item.capability === "workspace.chat"))
      throw error("workspace_resolve", "Chat Workspace manifest identity mismatch")
    return loaded.value
  }

  async function invoke(plugin: PluginHandle, name: string, input: Record<string, unknown>) {
    const api = plugin.apis.find(api => api.name === name)
    if (!api) throw error("panel_invoke", "Plugin has no requested API", [{ name }])
    const response = await api.invoke(input)
    if (response.error !== null) throw response.error
    return response.value
  }

  async function sendChat(request: DesktopRequest): Promise<Result> {
    const chatUrl = getChatUrl()
    if (!chatUrl) return resultError(error("workspace", "Chat Workspace is not ready"), "workspace")
    try {
      const url = new URL("./api", chatUrl)
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: request.method.startsWith("models_")
          ? { ...request, hostAuthorization: modelRegistrationGrant } : request }),
        signal: AbortSignal.timeout(15000) })
      if (!response.ok) throw error("workspace", "Chat Workspace request failed", [{ status: response.status }])
      const value: unknown = await response.json()
      if (!object(value) || !("error" in value) || !("value" in value))
        throw error("workspace", "Chat Workspace returned an invalid Result")
      return value as Result
    } catch (cause) { return resultError(cause, "workspace") }
  }

  async function launchWorkspace(): Promise<WorkspaceLaunch> {
    const workspacePlugin = await resolveWorkspacePlugin()
    const descriptor = await invoke(workspacePlugin, "describe", {})
    if (!object(descriptor) || typeof descriptor.pluginId !== "string" ||
      descriptor.pluginId !== workspacePlugin.manifest.id ||
      typeof descriptor.runtimeEntry !== "string" ||
      !/^[a-zA-Z0-9_/-]+\.(?:ts|js|mjs)$/.test(descriptor.runtimeEntry) ||
      typeof descriptor.rendererEntry !== "string" ||
      !/^[a-zA-Z0-9_/-]+\.html$/.test(descriptor.rendererEntry) ||
      typeof descriptor.embeddedScript !== "string" || !/^[a-zA-Z0-9_-]+\.js$/.test(descriptor.embeddedScript) ||
      typeof descriptor.embeddedStyle !== "string" || !/^[a-zA-Z0-9_-]+\.css$/.test(descriptor.embeddedStyle))
      throw error("workspace_resolve", "Chat Workspace plugin descriptor is invalid")
    const base = resolve(root, "plugins", descriptor.pluginId)
    const runtimeEntry = resolve(base, descriptor.runtimeEntry)
    const rendererFilename = descriptor.rendererEntry.slice(descriptor.rendererEntry.lastIndexOf("/") + 1)
    if (!runtimeEntry.startsWith(base + "\\") && !runtimeEntry.startsWith(base + "/"))
      throw error("workspace_resolve", "Chat Workspace runtime escaped its plugin directory")
    const extensionAgentControl = getExtensionAgentControl()
    const env = { ...process.env,
      HH_DESKTOP_ROOT: root,
      HH_DESKTOP_MODEL_GRANT: modelRegistrationGrant,
      ...(extensionAgentControl ? {
        HH_DESKTOP_EXTENSION_CONTROL_URL: extensionAgentControl.url,
        HH_DESKTOP_EXTENSION_CONTROL_SECRET: extensionAgentControl.secret,
      } : {}),
      HH_DESKTOP_WORKSPACE: argument("--workspace") ?? root,
      HH_DESKTOP_CONVERSATION: argument("--conversation") ?? "auto",
      ...(argument("--runtime-config") ? { HH_DESKTOP_RUNTIME: argument("--runtime-config") } : {}),
      ...(argument("--db-root") ? { HH_DESKTOP_DATABASE_ROOT: argument("--db-root") } : {}),
      ...(argument("--mcp-config") ? { HH_DESKTOP_MCP_CONFIG: argument("--mcp-config") } : {}),
    }
    const child = spawn(process.env.HH_DESKTOP_BUN ?? "bun",
      [runtimeEntry],
      { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    let stderr = ""
    let line = ""
    child.stderr.on("data", value => { stderr = (stderr + String(value)).slice(-12000) })
    const exit = new Promise<void>(done => child.once("close", done))
    const startup = new Promise<string>((done, fail) => {
      child.once("error", fail)
      child.once("close", (code, signal) =>
        fail(error("workspace_start", "Chat Workspace stopped before ready", [{ code, signal, stderr }])))
      child.stdout.on("data", chunk => {
        line += String(chunk)
        const newline = line.indexOf("\n")
        if (newline < 0) return
        try {
          const parsed: unknown = JSON.parse(line.slice(0, newline))
          if (!object(parsed) || parsed.type !== "workspace_ready" || typeof parsed.url !== "string")
            throw Error("Invalid Chat Workspace readiness descriptor")
          const url = new URL(parsed.url)
          if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
            !url.port || url.username || url.password || !url.pathname.endsWith("/" + rendererFilename))
            throw Error("Unsafe Chat Workspace URL")
          done(url.href)
        } catch (cause) { fail(cause) }
      })
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const url = await Promise.race([startup, new Promise<never>((_done, fail) => {
        timer = setTimeout(() => fail(error("workspace_start",
          "Chat Workspace did not become ready", [{ stderr }])), 30000)
      })])
      const entry: WorkspaceEntry = { pluginId: descriptor.pluginId, url,
        embeddedScript: descriptor.embeddedScript, embeddedStyle: descriptor.embeddedStyle }
      return { url, entry, async close() {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        await Promise.race([exit, new Promise<void>(done => setTimeout(done, 4000))])
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      } }
    } catch (cause) {
      child.kill()
      throw cause
    } finally { if (timer) clearTimeout(timer) }
  }

  return { launchWorkspace, sendChat }
}
