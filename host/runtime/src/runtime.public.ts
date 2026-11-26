import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { PluginRegistry } from "@hh/plugin"
import { createProcessBuffer } from "@hh/plugin/process-buffer"
import { error, object, isRequest } from "@hh/desktop-protocol"
import type { DesktopRequest, Result } from "@hh/desktop-protocol/types"
import { createExtensionCatalog } from "./extension_catalog.owner.js"
import { createExtensionRuntimeOwner } from "./extension_runtime.owner.js"
import { createExtensionPackageSupport } from "./desktop_host.extension_package.support_public.js"
import { createDesktopModelRegistrationSupport } from "./desktop_host.models.support_public.js"
import { createDesktopHostWorkspaceRuntime, type WorkspaceLaunch } from "./desktop_host.workspace_runtime.support_public.js"
import { createDesktopPanelLifecycle } from "./desktop_host.panel_lifecycle.support_public.js"
import { canReuseExtensionPanel } from "./extension_panel_reuse.js"
import { createDesktopAgentDeploySupport } from "./desktop_host.agent_deploy.support_public.js"
import { startExtensionAgentControl } from "./extension_agent_control.owner.js"
import { createExtensionCommands } from "./extension_commands.public.js"

export type HostRuntimeOptions = {
  root: string; profile: string; argument: (name: string) => string | undefined
  extensionHostToken?: string; nodeExecutable?: string
}

/** One canonical Host owner. No browser globals, Electron, Session database,
 * or backend implementation imports. The selected frontend owns only its UI.
 * Backend capability registration stays on the existing private HTTP API. */
export async function createHostRuntime(options: HostRuntimeOptions) {
  const { root, profile, argument, extensionHostToken } = options
  await mkdir(profile, { recursive: true })
  const extensionCatalog = createExtensionCatalog(resolve(root, "configs/extension.toml"), profile, { error, object })
  const extensionRuntime = createExtensionRuntimeOwner(root, { Registry: PluginRegistry,
    errorPort: { normalize_error, is_hh_error }, createProcessBuffer, error,
    ...(options.nodeExecutable ? { nodeExecutable: options.nodeExecutable } : {}) })
  type Handle = Awaited<ReturnType<typeof extensionRuntime.resolveExtension>>
  async function invoke(plugin: Handle, name: string, input: Record<string, unknown>) {
    const api = plugin.apis.find(candidate => candidate.name === name)
    if (!api) throw error("panel_invoke", "Plugin has no requested API", [{ name }])
    const response = await api.invoke(input)
    if (response.error !== null) throw response.error
    return response.value
  }
  const resultError = (cause: unknown, operation: string): Result => ({
    value: null, error: normalize_error(cause, { source: "desktop", operation }),
  })
  const extensionPackage = createExtensionPackageSupport({ root, extensionCatalog,
    protocol: { error, object }, resolveExtension: extensionRuntime.resolveExtension, invoke })
  const { launchWorkspace, sendChat } = createDesktopHostWorkspaceRuntime({
    root, argument, loadWorkspacePlugin: extensionRuntime.loadWorkspacePlugin,
    invoke, resultError, protocol: { error, object },
  })
  const extensionModels = createDesktopModelRegistrationSupport({ extensionCatalog,
    resolveExtension: extensionRuntime.resolveExtension, invoke, sendChat, protocol: { error, object } })
  let workspace: WorkspaceLaunch | undefined
  const panelLifecycle = createDesktopPanelLifecycle({ extensionCatalog,
    resolveExtension: extensionRuntime.resolveExtension, invoke, sendChat,
    getChatUrl: () => workspace?.url ?? "", canReuseExtensionPanel, protocol: { error },
    normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }) })
  const { handleAgentExtensionCommand } = createDesktopAgentDeploySupport({ root, catalog: extensionCatalog,
    extensionRuntime, extensionPackage, registerOwnedModels: extensionModels.registerOwnedModels,
    getPanel: panelLifecycle.getPanel, closeExtension: panelLifecycle.closeExtension,
    closeRetainedExtension: panelLifecycle.closeRetainedExtension, resultError, protocol: { error } })
  const extensionCommand = createExtensionCommands({ extensionCatalog, panelLifecycle, sendChat, resultError,
    protocol: { error, object }, validateExtensionInstall: extensionPackage.validateExtensionInstall,
    registerExtensionCapabilities: extensionModels.onInstall, releaseExtensionCapabilities: extensionModels.onUninstall,
    releaseExtension: extensionRuntime.releaseExtension,
    uninstallExtension: async spec => invoke(await extensionRuntime.resolveExtension(spec), "uninstall", {}) })
  let agentControl: Awaited<ReturnType<typeof startExtensionAgentControl>> | undefined
  let registered = false
  let starting: Promise<WorkspaceLaunch> | undefined
  let closing: Promise<void> | undefined
  async function registerExtensionHost(url: string | null) {
    if (!extensionHostToken) return
    if (!workspace) throw error("extension_host", "Workspace is not configured")
    const response = await fetch(new URL("/v1/extension/host", workspace.url), {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + extensionHostToken },
      body: JSON.stringify({ url }), redirect: "error", signal: AbortSignal.timeout(10000),
    })
    const receipt: unknown = await response.json()
    if (!response.ok || !object(receipt) || receipt.error !== null || receipt.value !== true)
      throw object(receipt) && receipt.error ? receipt.error : error("extension_host", "Chat rejected Host registration")
  }
  async function cleanup() {
    const failures: ReturnType<typeof normalize_error>[] = []
    const release = async (operation: string, action: () => Promise<unknown>) => {
      try { await action() } catch (cause) { failures.push(normalize_error(cause, { source: "desktop", operation })) }
    }
    if (registered) await release("detach_agent_control", () => registerExtensionHost(null))
    registered = false
    await release("stop_agent_control", async () => { await agentControl?.close() })
    await release("close_panels", panelLifecycle.closeAll)
    await release("stop_extensions", extensionRuntime.shutdown)
    await release("disconnect_workspace", async () => { await workspace?.close() })
    workspace = undefined
    if (failures.length) throw { source: "desktop", operation: "shutdown", type: "dependency_error",
      message: "Host Runtime shutdown encountered errors", data: [], causes: failures }
  }
  function start(): Promise<WorkspaceLaunch> {
    if (closing) return Promise.reject(error("host_runtime", "Host Runtime is closing"))
    return starting ??= (async () => {
      try {
        // Catalog initialization is part of startup; catch errors before any
        // extension/agent control registration can become externally visible.
        await extensionCatalog
        agentControl = await startExtensionAgentControl(handleAgentExtensionCommand, {
          error, object, normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }),
        }, extensionHostToken)
        workspace = await launchWorkspace()
        // A lost acknowledgement may still have installed the URL. Attempt a
        // detach on failure rather than leaving a stale Host endpoint behind.
        registered = !!extensionHostToken
        await registerExtensionHost(agentControl.url)
        await extensionModels.restoreExtensionModels()
        return workspace
      } catch (cause) {
        try { await cleanup() } catch (cleanupFailure) {
          throw { source: "desktop", operation: "host_runtime_start", type: "dependency_error",
            message: "Host Runtime startup and cleanup failed", data: [], causes: [
              normalize_error(cause, { source: "desktop", operation: "host_runtime_start" }),
              normalize_error(cleanupFailure, { source: "desktop", operation: "host_runtime_cleanup" }),
            ] }
        }
        throw cause
      }
    })()
  }
  function close(): Promise<void> {
    return closing ??= (async () => {
      await starting?.catch(() => undefined)
      await cleanup()
    })()
  }
  async function chatRequest(request: unknown): Promise<Result> {
    if (!isRequest(request) || request.method === "shutdown")
      return resultError(error("chat_request", "Invalid or forbidden Chat Workspace request"), "chat_request")
    return sendChat(request as DesktopRequest)
  }
  return { start, close, chatRequest, extensionCommand, setLifecycle: panelLifecycle.setLifecycle,
    resetPanels: panelLifecycle.resetForNavigation, closePanels: panelLifecycle.closeAll }
}

export type HostRuntime = Awaited<ReturnType<typeof createHostRuntime>>
