import { spawn } from "node:child_process"
import { resolve } from "node:path"
import type { DesktopRequest, Result } from "@hh/desktop-protocol/types"
import type { WorkspaceEntry, WorkspaceLaunch, DesktopHostWorkspaceRuntimeDependencies } from "./desktop_host.workspace_runtime.contract.js";


export type { WorkspaceEntry } from "./desktop_host.workspace_runtime.contract.js";

export type { WorkspaceLaunch } from "./desktop_host.workspace_runtime.contract.js";

export type { DesktopHostWorkspaceRuntimeDependencies } from "./desktop_host.workspace_runtime.contract.js";

/** Host owns the built-in Chat Workspace child and its HTTP request boundary. */
export function createDesktopHostWorkspaceRuntime<Handle extends {
  manifest: { id: string; capabilities?: { provides: readonly { capability: string }[] } }
}>({
  root, argument, modelRegistrationGrant, getExtensionAgentControl, getChatUrl, onWorkspaceExit,
  loadWorkspacePlugin, invoke, resultError, protocol,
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

  async function resolveWorkspacePlugin(): Promise<Handle> {
    const manifestPath = resolve(root, "plugins/chat-workspace/plugin.json")
    const plugin = await loadWorkspacePlugin(manifestPath)
    if (plugin.manifest.id !== "chat-workspace" ||
      !plugin.manifest.capabilities?.provides.some(item => item.capability === "workspace.chat"))
      throw error("workspace_resolve", "Chat Workspace manifest identity mismatch")
    return plugin
  }

  async function sendChat(request: DesktopRequest): Promise<Result> {
    const chatUrl = getChatUrl()
    if (!chatUrl) return resultError(error("workspace", "Chat Workspace is not ready"), "workspace")
    try {
      const url = new URL("./api", chatUrl)
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: (request.method.startsWith("models_") || request.method === "vendor_conversation" || request.method === "panel_context")
          ? { ...request, hostAuthorization: modelRegistrationGrant } : request }),
        signal: AbortSignal.timeout(15000) })
      if (!response.ok) throw error("workspace", "Chat Workspace request failed", [{ status: response.status }])
      const value: unknown = await response.json()
      if (!object(value) || !("error" in value) || !("value" in value))
        throw error("workspace", "Chat Workspace returned an invalid Result")
      return value as Result
    } catch (cause) { return resultError(cause, "workspace") }
  }

  // Public composition resolves the Job executable; this group owns only the
  // workspace child lifecycle, never another support group's selection policy.
  async function launchWorkspace(jobOwnerExecutable: string): Promise<WorkspaceLaunch> {
    const workspacePlugin = await resolveWorkspacePlugin()
    const descriptor = await invoke(workspacePlugin, "describe", {})
    if (!object(descriptor) || typeof descriptor.pluginId !== "string" ||
      descriptor.pluginId !== workspacePlugin.manifest.id ||
      typeof descriptor.runtimeEntry !== "string" ||
      !/^[a-zA-Z0-9_/-]+\.mjs$/.test(descriptor.runtimeEntry) ||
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
    // Host-owned Job covers Chat Workspace AND its native/Session/MCP children.
    // A retained parent process handle makes it impossible for the backend to
    // outlive a crashed Host, even when its stdout pipe remains open.
    const child = spawn(jobOwnerExecutable,
      ["--parent-pid", String(process.pid), "--", process.execPath, runtimeEntry],
      { cwd: root, env: { ...env, ELECTRON_RUN_AS_NODE: "1",
          HH_WORKSPACE_HOST_STDIN: "1" },
        windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    let stderr = ""
    let line = ""
    let ready = false
    let stopping = false
    child.stdin?.on("error", () => {
      // A just-exited supervisor may already have closed its stdin pipe.
      // Its close event is the authoritative lifecycle signal.
    })
    child.stderr.on("data", value => { stderr = (stderr + String(value)).slice(-12000) })
    const exit = new Promise<void>(done => child.once("close", () => done()))
    child.once("close", (code, signal) => {
      if (ready && !stopping) onWorkspaceExit?.({ code, signal, stderr })
    })
    const startup = new Promise<{ url: string; remoteUrl?: string }>((done, fail) => {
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
          let remoteUrl: string | undefined
          if (typeof parsed.remote_url === "string") {
            const remote = new URL(parsed.remote_url)
            const lanIp = process.env.HH_CHAT_REMOTE_LAN_IP
            if (!lanIp || remote.protocol !== "http:" || remote.hostname !== lanIp ||
              !remote.port || remote.username || remote.password || remote.search ||
              remote.hash || !/^\/[a-f0-9]{48}\/mobile\/index\.html$/.test(remote.pathname))
              throw Error("Unsafe Chat Workspace LAN URL")
            remoteUrl = remote.href
          }
          done({ url: url.href, ...(remoteUrl ? { remoteUrl } : {}) })
        } catch (cause) { fail(cause) }
      })
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const connection = await Promise.race([startup, new Promise<never>((_done, fail) => {
        timer = setTimeout(() => fail(error("workspace_start",
          "Chat Workspace did not become ready", [{ stderr }])), 30000)
      })])
      ready = true
      const { url, remoteUrl } = connection
      const entry: WorkspaceEntry = { pluginId: descriptor.pluginId, url,
        ...(remoteUrl ? { remoteUrl } : {}),
        embeddedScript: descriptor.embeddedScript, embeddedStyle: descriptor.embeddedStyle }
      return { url, entry, async close() {
        stopping = true
        // Pipe EOF signals graceful Session/SQLite cleanup through job_owner.
        child.stdin?.end()
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        try { await Promise.race([exit, new Promise<void>(done => {
          closeTimer = setTimeout(done, 30000)
        })]) } finally { if (closeTimer) clearTimeout(closeTimer) }
        if (child.exitCode === null && child.signalCode === null) {
          child.kill() // Job close revokes ALL remaining native descendants.
          await exit
        }
      } }
    } catch (cause) {
      child.kill()
      throw cause
    } finally { if (timer) clearTimeout(timer) }
  }

  return { launchWorkspace, sendChat }
}
