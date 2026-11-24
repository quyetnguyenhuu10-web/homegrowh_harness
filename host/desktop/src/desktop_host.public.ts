import { app, BrowserWindow, ipcMain } from "electron"
import { spawn } from "node:child_process"
import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs"
import { resolve } from "node:path"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { PluginRegistry } from "@hh/plugin"
import { createProcessBuffer } from "@hh/plugin/process-buffer"
import { createExtensionCatalog } from "./extension_catalog.owner.js"
import { createExtensionRuntimeOwner } from "./extension_runtime.owner.js"
import { createExtensionPackageSupport } from "./desktop_host.extension_package.support_public.js"
import { createDesktopModelRegistrationSupport } from "./desktop_host.models.support_public.js"
import { registerDesktopSystemIpc } from "./desktop_host.system_ipc.support_public.js"
import { registerDesktopExtensionCommands } from "./desktop_host.extension_commands.support_public.js"
import { createDesktopHostWorkspaceRuntime } from "./desktop_host.workspace_runtime.support_public.js"
import { desktopJobOwner } from "./desktop_host.job_owner.support_public.js"
import { createDesktopAgentRendererBridge } from "./desktop_host.agent_renderer.support_public.js"
import { createDesktopAgentDeploySupport } from "./desktop_host.agent_deploy.support_public.js"
import { createDesktopPanelLifecycle } from "./desktop_host.panel_lifecycle.support_public.js"
import { canReuseExtensionPanel } from "./extension_panel_reuse.js"
import { startExtensionAgentControl } from "./extension_agent_control.owner.js"
import { createDesktopShutdown } from "./desktop_shutdown.owner.js"
import { createDesktopUpdateOwner } from "./desktop_update.owner.js"
import { createHostSearchHistory } from "./host_search_history.owner.js"
import { registerChatSurfaceNativeOwner } from "./chat_surface_native.owner.js"
import { registerDesktopUpdateNativeOwner } from "./desktop_update_native.owner.js"
import { error, object, isRequest, isChatUIProps, isChatUIAction, type Result } from "@hh/desktop-protocol"

type PluginHandle = Awaited<ReturnType<ReturnType<typeof createExtensionRuntimeOwner>["resolveExtension"]>>

const root = resolve(__dirname, "../../..")
const argument = (key: string) => {
  const index = process.argv.indexOf(key)
  return index < 0 ? undefined : process.argv[index + 1]
}
// Only the two independent owner processes receive the launcher capability.
// Remove it before any extension worker can inherit the environment.
const extensionHostToken = process.env.HH_CHAT_EXTENSION_HOST_TOKEN
delete process.env.HH_CHAT_EXTENSION_HOST_TOKEN
// Host owns the runtime configuration selection for all extension workers.
// A portable Setup writes the selected paths to runtimev2.toml; development
// uses the same config format, with no plugin-specific binary path fallback.
process.env.HH_RUNTIME_CONFIG_PATH = resolve(argument("--runtime-config")
  ?? resolve(root, "configs/runtimev2.toml"))
const profile = resolve(argument("--profile") ?? resolve(root, "host/desktop/.local/profile"))
mkdirSync(profile, { recursive: true })
app.setPath("userData", profile)

let window: BrowserWindow | null = null
let chatUrl = ""
let workspaceEntry: { pluginId: string; url: string; remoteUrl?: string;
  embeddedScript: string; embeddedStyle: string } | null = null
let closeWorkspace: (() => Promise<void>) | undefined
let exitCode = 0
const extensionCatalog = createExtensionCatalog(resolve(root, "configs/extension.toml"), profile, { error, object })
const searchHistory = createHostSearchHistory(profile)
const extensionRuntime = createExtensionRuntimeOwner(root, { Registry: PluginRegistry,
  errorPort: { normalize_error, is_hh_error },
  createProcessBuffer, error })
const resultError = (cause: unknown, operation: string): Result => ({
  value: null, error: normalize_error(cause, { source: "desktop", operation }),
})
const extensionPackage = createExtensionPackageSupport({root, extensionCatalog,
  protocol: { error, object },
  resolveExtension: spec => extensionRuntime.resolveExtension(spec), invoke })
const { launchWorkspace, sendChat } = createDesktopHostWorkspaceRuntime({
  root, argument,
  loadWorkspacePlugin: manifestPath => extensionRuntime.loadWorkspacePlugin(manifestPath),
  invoke, resultError, protocol: { error, object },
})
const extensionModels = createDesktopModelRegistrationSupport({extensionCatalog,
  resolveExtension: spec => extensionRuntime.resolveExtension(spec), invoke, sendChat,
  protocol: { error, object } })
const panelLifecycle = createDesktopPanelLifecycle({extensionCatalog,
  resolveExtension: spec => extensionRuntime.resolveExtension(spec), invoke, sendChat,
  getChatUrl: () => chatUrl, canReuseExtensionPanel,
  protocol: { error },
  normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }) })
let extensionAgentControl: Awaited<ReturnType<typeof startExtensionAgentControl>> | null = null
const agentRendererBridge = createDesktopAgentRendererBridge({
  getContents: () => window?.webContents,
  getChatUrl: () => chatUrl,
  protocol: { error, object },
})
const { handleAgentExtensionCommand } = createDesktopAgentDeploySupport({
  root, catalog: extensionCatalog, extensionRuntime, extensionPackage,
  registerOwnedModels: extensionModels.registerOwnedModels,
  getPanel: panelLifecycle.getPanel,
  closeExtension: panelLifecycle.closeExtension,
  closeRetainedExtension: panelLifecycle.closeRetainedExtension,
  notifyRenderer: agentRendererBridge.notify, resultError, protocol: { error },
})
const report = (cause: unknown, operation: string) =>
  process.stderr.write(`${JSON.stringify(resultError(cause, operation).error)}\n`)

// Errors raised during teardown cannot be read in a vanishing banner. Keep
// the original six-field error and all nested causes on disk before app.exit.
const reportShutdown = (cause: unknown) => {
  const original = resultError(cause, "shutdown").error
  try {
    appendFileSync(resolve(profile, "desktop-shutdown-errors.jsonl"),
      JSON.stringify({ recordedAt: new Date().toISOString(), error: original }) + "\n", "utf8")
  } catch (logFailure) { report(logFailure, "shutdown_error_log") }
  report(original, "shutdown")
}
const shutdown = createDesktopShutdown({
  requestQuit: () => app.quit(),
  hideWindow: () => { if (window && !window.isDestroyed()) window.hide() },
  cleanup: async () => { await closeWorkspace?.() },
  report: reportShutdown,
  exit: () => app.exit(exitCode),
})

async function invoke(plugin: PluginHandle, name: string, input: Record<string, unknown>) {
  const api = plugin.apis.find(candidate => candidate.name === name)
  if (!api) throw error("panel_invoke", "Plugin has no requested API", [{ name }])
  const response = await api.invoke(input)
  if (response.error !== null) throw response.error
  return response.value
}

async function run() {
  window = new BrowserWindow({
    title: "Homegrowth Harness", icon: resolve(root, "host/desktop/homegrowth_harness.ico"),
    width: 1320, height: 860, minWidth: 800, minHeight: 560,
    backgroundColor: "#101010", show: false, titleBarStyle: "hidden",
    titleBarOverlay: { color: "#222222", symbolColor: "#f0f0f0", height: 32 },
    webPreferences: { preload: resolve(__dirname, "preload.cjs"),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: true },
  })
  window.setMenu(null)
  window.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden") && !window?.isDestroyed()) window?.show()
  })
  const contents = window.webContents
  contents.on("render-process-gone", (_event, details) => {
    report(error("renderer", "Desktop renderer exited", [{ reason: details.reason, exitCode: details.exitCode }]), "renderer")
  })
  let chatSurfaceOwner: ReturnType<typeof registerChatSurfaceNativeOwner> | null = null
  // Secure Chat Surface grants are exact once-use URL+partition capabilities.
  // All generic Extension browsers retain their original stripped-preload rule.
  contents.on("will-attach-webview", (event, preferences, params) => {
    const chat = chatSurfaceOwner?.authorizeWebview(preferences, params)
    if (chat === "allow") return
    if (chat === "deny") { event.preventDefault(); return }
    const url = (() => { try { return new URL(params.src) } catch { return null } })()
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
      event.preventDefault()
      return
    }
    delete preferences.preload
    preferences.nodeIntegration = false
    preferences.contextIsolation = true
    preferences.sandbox = true
    preferences.webSecurity = true
    preferences.allowRunningInsecureContent = false
  })
  contents.on("did-attach-webview", (_event, guest) => {
    if (chatSurfaceOwner?.bindWebview(guest)) return
    guest.setWindowOpenHandler(() => ({ action: "deny" }))
    guest.session.setPermissionRequestHandler((_sender, _permission, done) => done(false))
  })
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", event => event.preventDefault())
  contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    agentRendererBridge.cancel(error("extension_agent_view", "Renderer navigated during extension operation"))
    // A new renderer restarts its local switch counter. The old DOM is gone,
    // so release its panel and invalidate in-flight opens before that new
    // renderer sends revisions starting from 1.
    void panelLifecycle.resetForNavigation().catch(cause => report(cause, "extension_navigation"))
  })
  contents.session.setPermissionRequestHandler((_sender, _permission, done) => done(false))
  const sender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== chatUrl)
      throw error("ipc", "Request came from an unknown renderer")
  }
  agentRendererBridge.register(contents, sender, report)
  const updates = createDesktopUpdateOwner({
    normalizeError: normalize_error,
    window: () => window,
    version: () => app.getVersion(),
    executable: () => process.execPath,
    quit: () => app.quit(),
  })
  ipcMain.handle("desktop:app-update", async (event, action: unknown) => {
    try {
      sender(event)
      if (action === "status") return { value: updates.status(), error: null }
      if (action === "check") return { value: await updates.check(), error: null }
      if (action === "download") {
        const result = await updates.download()
        // One user action: download, verify, hand off to visible NSIS, quit.
        return { value: result.phase === "ready" ? await updates.install() : result, error: null }
      }
      if (action === "install") return { value: await updates.install(), error: null }
      throw error("app_update", "Unknown app update action")
    } catch (cause) { return resultError(cause, "app_update") }
  })
  ipcMain.handle("desktop:workspace-entry", event => {
    try {
      sender(event)
      if (!workspaceEntry) throw error("workspace_entry", "Default workspace is not ready")
      return { value: workspaceEntry, error: null }
    } catch (cause) { return resultError(cause, "workspace_entry") }
  })
  ipcMain.on("desktop:extension-lifecycle", (event, request: unknown) => {
    try {
      sender(event)
      if (!object(request)) throw error("extension_lifecycle", "Invalid lifecycle registration")
      panelLifecycle.setLifecycle(request.extensionId, request.switchLifecycle)
    } catch (cause) { report(cause, "extension_lifecycle") }
  })
  registerDesktopExtensionCommands({
    sender, extensionCatalog, panelLifecycle, sendChat, resultError,
    protocol: { error, object },
    validateExtensionInstall: extensionPackage.validateExtensionInstall,
    registerExtensionCapabilities: extensionModels.onInstall,
    releaseExtensionCapabilities: extensionModels.onUninstall,
    releaseExtension: extensionRuntime.releaseExtension,
    uninstallExtension: async spec => {
      const handle = await extensionRuntime.resolveExtension(spec)
      return invoke(handle, "uninstall", {})
    },
  })
  registerDesktopSystemIpc({sender, resultError, searchHistory, error})
  chatSurfaceOwner = registerChatSurfaceNativeOwner({
    window, url: () => chatUrl, assertParentSender: sender, resultError,
    protocol: { error, object, isChatUIProps, isChatUIAction },
  })
  ipcMain.handle("desktop:chat-request", async (event, request: unknown) => {
    try {
      if (event.sender === contents) sender(event)
      else if (chatSurfaceOwner) chatSurfaceOwner.assertChatSender(event)
      else throw error("chat_request", "Chat Workspace surface owner is unavailable")
      if (!isRequest(request) || request.method === "shutdown")
        throw error("chat_request", "Invalid or forbidden Chat Workspace request")
      const result = await sendChat(request)
      if (event.sender !== contents) chatSurfaceOwner?.recordDraftRequest(event, request, result)
      return result
    } catch (cause) { return resultError(cause, "chat_request") }
  })
  registerDesktopUpdateNativeOwner({
    window, assertParentSender: sender, resultError,
  })
  contents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) chatSurfaceOwner?.clear()
  })
  window.on("close", shutdown.onWindowClose)
  extensionAgentControl = await startExtensionAgentControl(handleAgentExtensionCommand, {
    error, object,
    normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }),
  }, extensionHostToken)
  const workspace = await launchWorkspace()
  chatUrl = workspace.url
  workspaceEntry = workspace.entry
  const registerExtensionHost = async (url: string | null) => {
    if (!extensionHostToken) return
    const response = await fetch(new URL("/v1/extension/host", chatUrl), {
      method: "POST", headers: { "Content-Type": "application/json",
        Authorization: "Bearer " + extensionHostToken },
      body: JSON.stringify({ url }), redirect: "error", signal: AbortSignal.timeout(10000),
    })
    const receipt: unknown = await response.json()
    if (!response.ok || !object(receipt) || receipt.error !== null || receipt.value !== true)
      throw object(receipt) && receipt.error ? receipt.error : error("extension_host", "Chat rejected Host registration")
  }
  await registerExtensionHost(extensionAgentControl.url)
  await extensionModels.restoreExtensionModels()
  closeWorkspace = async () => {
    const failures: ReturnType<typeof normalize_error>[] = []
    const release = async (operation: string, action: () => Promise<unknown>) => {
      try { await action() }
      catch (cause) { failures.push(normalize_error(cause, { source: "desktop", operation })) }
    }
    await release("close_panels", () => panelLifecycle.closeAll())
    await release("stop_extensions", () => extensionRuntime.shutdown())
    agentRendererBridge.cancel(error("extension_agent_view", "Desktop is shutting down"))
    // Desktop detaches its local client only. The independent Root and Chat
    // services keep running after the window and extension processes close.
    await release("disconnect_workspace", () => workspace.close())
    await release("detach_agent_control", () => registerExtensionHost(null))
    await release("stop_agent_control", async () => { await extensionAgentControl?.close() })
    if (failures.length) throw {
      source: "desktop", operation: "shutdown", type: "dependency_error",
      message: "Desktop shutdown encountered errors", data: [], causes: failures,
    }
  }
  await window.loadURL(chatUrl)
  if (process.argv.includes("--startup-check")) {
    // Only the explicit, isolated stack check uses this path. Verify the
    // actual mounted renderer and its bootstrap RPC, not merely the HTML.
    await contents.executeJavaScript(`(async () => {
      const root = document.getElementById("root");
      if (!root) throw Error("Chat renderer mount node is absent");
      if (!root.childElementCount) await new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (root.childElementCount) { clearTimeout(deadline); observer.disconnect(); resolve(); }
        });
        const deadline = setTimeout(() => { observer.disconnect(); reject(Error("Chat renderer did not mount")); }, 7000);
        observer.observe(root, { childList: true });
      });
      const response = await fetch(new URL("api", location.href), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method: "bootstrap" } }),
      });
      const packet = await response.json();
      if (!response.ok || packet.error !== null || !Array.isArray(packet.value?.conversations)
          || (!packet.value.selectedId && !packet.value.newChatRepositoryPath))
        throw Error("Chat renderer bootstrap failed");
      const preferenceResponse = await fetch(new URL("api", location.href), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method: "get_ui_preferences" } }),
      });
      const preferences = await preferenceResponse.json();
      if (!preferenceResponse.ok || preferences.error !== null || !preferences.value
          || JSON.stringify(preferences.value) !== JSON.stringify(packet.value.uiPreferences))
        throw Error("Chat renderer preference recovery failed: " + JSON.stringify(preferences.error));
    })()`)
  }
  // The supervisor must not announce a successful startup until the actual
  // Electron Host has loaded the renderer supplied by Chat.
  if (process.argv.includes("--supervised-desktop"))
    process.stdout.write(JSON.stringify({ type: "desktop_control_ready", url: chatUrl }) + "\n")
  if (process.argv.includes("--startup-check")) app.quit()
}

/** Public Electron Host entrypoint. Compose owners; never place feature lifecycle in the boot shim. */
export function startDesktopHost(): void {
  // Electron can be launched directly from Explorer, tests or an installed
  // shortcut, bypassing scripts/start.mjs. Relauch exactly once into the
  // native kill-on-close Job so *all* Host children (including extension forks)
  // belong to an owner even when the visible window is never opened.
  if (process.platform === "win32" && process.env.HH_CLI_JOB_BOUND !== "1") {
    // Explorer/Start-menu launchers create a GUI process with no valid stderr
    // handle. Inheriting that handle into the native Job Owner can make its
    // CreateProcessW fail after this bootstrap has already exited successfully.
    // Give Job Owner real, inheritable std handles and preserve its errors
    // outside the short-lived initial Electron process.
    const launchLog = resolve(profile, "desktop-launch-errors.log")
    const diagnostic = openSync(launchLog, "a")
    let supervisor: ReturnType<typeof spawn>
    try {
      supervisor = spawn(desktopJobOwner(root),
        ["--", process.execPath, ...process.argv.slice(1)],
        { cwd: root, env: { ...process.env,
          ...(extensionHostToken ? { HH_CHAT_EXTENSION_HOST_TOKEN: extensionHostToken } : {}) },
          windowsHide: true, detached: true,
          stdio: ["ignore", "ignore", diagnostic] })
    } finally { closeSync(diagnostic) }
    supervisor.once("error", cause => { report(cause, "job_owner_start"); app.exit(1) })
    supervisor.once("spawn", () => { supervisor.unref(); app.exit(0) })
    return
  }
  app.on("before-quit", shutdown.onBeforeQuit)
  void app.whenReady().then(run).catch(cause => {
    exitCode = 1
    report(cause, "main")
    app.quit()
  })
}

// This Public module is the Electron main bundle entrypoint. Start exactly
// once when the module executes, including when another Electron entry
// explicitly requires dist/main.cjs (the panel test and installed launcher).
startDesktopHost()
