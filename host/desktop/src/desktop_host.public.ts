import { app, BrowserWindow, ipcMain } from "electron"
import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import type { PluginHandle } from "../../../package/plugin/src/plugin.js"
import { createExtensionCatalog } from "./extension_catalog.owner.js"
import { createExtensionRuntimeOwner } from "./extension_runtime.owner.js"
import { createExtensionPackageSupport } from "./desktop_host.extension_package.support_public.js"
import { createDesktopModelRegistrationSupport } from "./desktop_host.models.support_public.js"
import { registerExtensionSetupHandlers } from "./desktop_host.extension_setup.support_public.js"
import { registerDesktopSystemIpc } from "./desktop_host.system_ipc.support_public.js"
import { registerDesktopExtensionCommands } from "./desktop_host.extension_commands.support_public.js"
import { createDesktopHostWorkspaceRuntime } from "./desktop_host.workspace_runtime.support_public.js"
import { createDesktopAgentRendererBridge } from "./desktop_host.agent_renderer.support_public.js"
import { createDesktopAgentDeploySupport } from "./desktop_host.agent_deploy.support_public.js"
import { createDesktopPanelLifecycle } from "./desktop_host.panel_lifecycle.support_public.js"
import { canReuseExtensionPanel } from "./extension_panel_reuse.js"
import { startExtensionAgentControl } from "./extension_agent_control.owner.js"
import { error, object, type Result } from "./desktop_protocol.public.js"

const root = resolve(__dirname, "../../..")
const argument = (key: string) => {
  const index = process.argv.indexOf(key)
  return index < 0 ? undefined : process.argv[index + 1]
}
const profile = resolve(argument("--profile") ?? resolve(root, "host/desktop/.local/profile"))
/** Only the Electron Host holds the write-capability for extension models. */
const modelRegistrationGrant = randomUUID() + randomUUID()
mkdirSync(profile, { recursive: true })
app.setPath("userData", profile)

let window: BrowserWindow | null = null
let chatUrl = ""
let workspaceEntry: { pluginId: string; url: string; embeddedScript: string; embeddedStyle: string } | null = null
let closeWorkspace: (() => Promise<void>) | undefined
let quitting = false
const extensionCatalog = createExtensionCatalog(resolve(root, "configs/extension.toml"), profile)
const extensionRuntime = createExtensionRuntimeOwner(root)
const extensionPackage = createExtensionPackageSupport({root, extensionCatalog,
  resolveExtension: spec => extensionRuntime.resolveExtension(spec), invoke })
const { launchWorkspace, sendChat } = createDesktopHostWorkspaceRuntime({
  root, argument, modelRegistrationGrant, getExtensionAgentControl: () => extensionAgentControl,
  getChatUrl: () => chatUrl,
})
const extensionModels = createDesktopModelRegistrationSupport({extensionCatalog,
  resolveExtension: spec => extensionRuntime.resolveExtension(spec), invoke, sendChat })
const panelLifecycle = createDesktopPanelLifecycle({extensionCatalog,
  resolveExtension: spec => extensionRuntime.resolveExtension(spec), invoke, sendChat,
  getChatUrl: () => chatUrl, canReuseExtensionPanel })
let extensionAgentControl: Awaited<ReturnType<typeof startExtensionAgentControl>> | null = null
const agentRendererBridge = createDesktopAgentRendererBridge({
  getContents: () => window?.webContents,
  getChatUrl: () => chatUrl,
})
const resultError = (cause: unknown, operation: string): Result => ({
  value: null, error: normalize_error(cause, { source: "desktop", operation }),
})
const { handleAgentExtensionCommand } = createDesktopAgentDeploySupport({
  root, catalog: extensionCatalog, extensionRuntime, extensionPackage,
  registerOwnedModels: extensionModels.registerOwnedModels,
  getPanel: panelLifecycle.getPanel,
  closeExtension: panelLifecycle.closeExtension,
  closeRetainedExtension: panelLifecycle.closeRetainedExtension,
  notifyRenderer: agentRendererBridge.notify, resultError,
})
const report = (cause: unknown, operation: string) =>
  process.stderr.write(`${JSON.stringify(resultError(cause, operation).error)}\n`)

async function invoke(plugin: PluginHandle, name: string, input: Record<string, unknown>) {
  const api = plugin.apis.find(api => api.name === name)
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
    titleBarOverlay: { color: "#161616", symbolColor: "#ececec", height: 32 },
    webPreferences: { preload: resolve(__dirname, "preload.cjs"),
      nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  window.setMenu(null)
  window.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden") && !window?.isDestroyed()) window?.show()
  })
  const contents = window.webContents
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
  ipcMain.handle("desktop:active-repository", (event, request: unknown): Promise<Result> => {
    try { sender(event) }
    catch (cause) { return Promise.resolve(resultError(cause, "active_repository")) }
    return panelLifecycle.selectActiveRepository(request)
  })
  registerDesktopExtensionCommands({
    sender, extensionCatalog, panelLifecycle, sendChat, resultError,
    validateExtensionInstall: extensionPackage.validateExtensionInstall,
    registerOwnedModels: extensionModels.registerOwnedModels,
    releaseExtension: extensionRuntime.releaseExtension,
  })
  registerExtensionSetupHandlers({root, extensionCatalog, getPanel: panelLifecycle.getPanel, sender, invoke, resultError})
  registerDesktopSystemIpc({sender, resultError})
  window.on("close", event => {
    if (!quitting) { event.preventDefault(); app.quit() }
  })
  extensionAgentControl = await startExtensionAgentControl(handleAgentExtensionCommand)
  const workspace = await launchWorkspace()
  chatUrl = workspace.url
  workspaceEntry = workspace.entry
  await extensionModels.restoreExtensionModels()
  closeWorkspace = async () => {
    try {
      await panelLifecycle.closeAll()
    }
    finally {
      try { await extensionRuntime.shutdown() }
      finally {
        agentRendererBridge.cancel(error("extension_agent_view", "Desktop is shutting down"))
        try { await workspace.close() }
        finally { await extensionAgentControl?.close() }
      }
    }
  }
  await window.loadURL(chatUrl)
}

/** Public Electron Host entrypoint. Compose owners; never place feature lifecycle in the boot shim. */
export function startDesktopHost(): void {
  app.on("before-quit", event => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    void (async () => {
      try { await closeWorkspace?.() }
      catch (cause) { report(cause, "shutdown") }
      finally { app.exit(0) }
    })()
  })
  void app.whenReady().then(run).catch(cause => {
    report(cause, "main")
    app.quit()
  })
}
