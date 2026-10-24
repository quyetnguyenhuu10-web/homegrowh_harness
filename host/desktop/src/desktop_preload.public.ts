import { contextBridge, ipcRenderer } from "electron"
import { error, object, type Result, type DesktopNavigationLocation, type DesktopPanelState,
  type EmbeddedViewContribution } from "./desktop_protocol.public.js"
import { normalize_error } from "@hh/error-contract"
import { installHostLayoutOwner } from "./host_panel_layout.owner.js"
import { installNavigationHistoryOwner } from "./navigation_history.owner.js"
import hostCss from "./desktop_shell.css"
import navigationCss from "./navigation_history.css"
import panelCss from "./extension_panel.css"
import extensionCss from "./extension_workspace.css"
import extensionNotificationCss from "./extension_notifications.css"
import { createViewContributionOwner } from "./view_contributions.owner.js"
import { createExtensionWorkspace } from "./extension_workspace.owner.js"
import { createActiveRepositoryBuffer, type ActiveRepository } from "./active_repository_buffer.owner.js"

let resolveShell!: () => void
const shellReady = new Promise<void>(done => { resolveShell = done })
const contributions = createViewContributionOwner()
const activeRepositories = createActiveRepositoryBuffer()
let activeRepositoryRevision = 0
const workspaceContributions = createViewContributionOwner({ runtimeId: "hh-host-workspace",
  slotIds: { topbar: "hh-host-workspace-topbar" } })
let extensionUi: ReturnType<typeof createExtensionWorkspace> | null = null
let history: ReturnType<typeof installNavigationHistoryOwner> | null = null
let navigationHandler: ((location: DesktopNavigationLocation) => Promise<void>) | null = null

/** Host-origin agent operations are delivered to the actual view owner.
 * Reply only after the catalog was rendered or the extension finished mounting.
 */
ipcRenderer.on("desktop:extension-agent-command", (_event, request: unknown) => {
  if (!object(request) || typeof request.requestId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(request.requestId)) return
  void (async () => {
    try {
      if (request.method !== "refresh" && request.method !== "open" && request.method !== "reload")
        throw error("extension_agent_view", "Unknown renderer extension operation")
      await shellReady
      if (!extensionUi) throw error("extension_agent_view", "Extension outlet is not mounted")
      await extensionUi.refreshCatalog(true)
      if (request.method === "open") {
        if (typeof request.extensionId !== "string" ||
          request.conversationId !== undefined && typeof request.conversationId !== "string")
          throw error("extension_agent_view", "Invalid activation target")
        await extensionUi.openInstalled(request.extensionId, request.conversationId as string | undefined)
      }
      if (request.method === "reload") {
        if (typeof request.extensionId !== "string")
          throw error("extension_agent_view", "Missing extension reload identity")
        await extensionUi.reloadInstalled(request.extensionId)
      }
      ipcRenderer.send("desktop:extension-agent-ack", { requestId: request.requestId,
        value: true, error: null })
    } catch (cause) {
      ipcRenderer.send("desktop:extension-agent-ack", { requestId: request.requestId,
        value: null, error: normalize_error(cause, { source: "desktop", operation: "extension_agent_view" }) })
    }
  })()
})

/** Host owns state of each frame, never the plugin content in it. */
function setLayoutState(state: DesktopPanelState): void {
  if (!["closed", "loading", "ready"].includes(state.panel) || typeof state.rail !== "boolean")
    throw error("layout_state", "Invalid Host presentation state")
  const shell = document.getElementById("hh-host-shell")
  const panel = document.getElementById("hh-host-panel")
  if (!shell || !panel)
    throw error("layout_state", "Host layout is not mounted")
  panel.dataset.panelPhase = state.panel
  panel.dataset.railVisible = String(state.rail)
  panel.dataset.shellOpen = String(state.panel !== "closed" || state.rail)
  if ((state.panel !== "closed" || state.rail) && !extensionUi) throw error("layout_state", "Extension UI is not ready")
}

function createHostShell(): void {
  const root = document.getElementById("root")
  if (!root || document.getElementById("hh-host-shell")) return
  const styles = document.createElement("style")
  styles.id = "hh-host-layout-styles"
  styles.textContent = hostCss + "\n" + panelCss + "\n" + extensionCss + "\n" + extensionNotificationCss + "\n" + navigationCss
  document.head.append(styles)
  const titlebar = document.querySelector<HTMLElement>(".desktop-titlebar")
  if (!titlebar) throw error("navigation_history", "Desktop titlebar is missing")

  const shell = document.createElement("div")
  shell.id = "hh-host-shell"
  shell.className = "hh-host-layout"
  history = installNavigationHistoryOwner(titlebar)
  const topbar = document.createElement("div")
  topbar.id = "hh-host-workspace-topbar"
  topbar.className = "hh-workspace-topbar-outlet"
  titlebar.append(topbar)
  if (navigationHandler) history.setNavigateHandler(navigationHandler)
  shell.innerHTML = `
    <main class="hh-workspace-outlet" id="hh-host-workspace" aria-label="Workspace"></main>
    <div class="hh-right-panel-slot" id="hh-host-panel" aria-label="Plugin Right Panel"
      data-panel-phase="closed" data-rail-visible="false" data-shell-open="false">
      <div class="extension-workspace">
        <div id="hh-extension-content" class="extension-content">
          <section id="hh-extension-view" class="host-contributed-view" hidden></section>
        </div>
        <nav id="hh-extension-rail" class="extension-rail" aria-label="Extensions"></nav>
      </div>
    </div>
    <div class="hh-right-panel-split" id="hh-host-panel-split" role="separator"
      aria-label="Thay đổi độ rộng Extensions" aria-orientation="vertical" tabindex="0">
      <span class="hh-right-panel-split-line" aria-hidden="true"></span>
    </div>`
  root.append(shell)
  const dispose = installHostLayoutOwner(shell)
  extensionUi = createExtensionWorkspace(async request =>
    ipcRenderer.invoke("desktop:extension-command", request), contributions,
    async raw => {
      const response: Result = await ipcRenderer.invoke("desktop:copy-text", raw)
      if (response.error) throw response.error
      if (response.value !== true) throw error("extension_error_copy", "Clipboard did not confirm copy")
    })
  window.addEventListener("unload", () => {
    extensionUi?.dispose(); dispose(); contributions.clear(); contributions.disposeRetained()
    workspaceContributions.clear(); history?.dispose(); topbar.remove()
  }, { once: true })
  resolveShell()
  void ipcRenderer.invoke("desktop:workspace-entry").then(async (response: unknown) => {
    if (!object(response) || !("value" in response) || !("error" in response))
      throw error("workspace_entry", "Default workspace Result is invalid")
    if (response.error !== null) throw response.error
    const entry: unknown = response.value
    if (!entry || typeof entry !== "object" || !("pluginId" in entry) || !("url" in entry)
      || !("embeddedScript" in entry) || !("embeddedStyle" in entry)
      || typeof entry.pluginId !== "string" || typeof entry.url !== "string"
      || typeof entry.embeddedScript !== "string" || typeof entry.embeddedStyle !== "string")
      throw error("mount_workspace", "Default workspace entry is invalid")
    await workspaceContributions.mount(entry.pluginId, entry.url, entry.embeddedScript, entry.embeddedStyle)
  }).catch(cause => {
    const issue = normalize_error(cause, { source: "desktop", operation: "mount_workspace" })
    const alert = document.createElement("pre")
    alert.setAttribute("role", "alert"); alert.textContent = JSON.stringify(issue, null, 2)
    document.getElementById("hh-host-workspace")?.replaceChildren(alert)
    document.documentElement.dataset.desktopStartupError = "true"
  })
}

// An async plugin entry can wait for shellReady without deadlocking DOMContentLoaded.
const mountObserver = new MutationObserver(() => {
  if (!document.getElementById("root")) return
  mountObserver.disconnect()
  createHostShell()
})
mountObserver.observe(document, { childList: true, subtree: true })
if (document.getElementById("root")) {
  mountObserver.disconnect()
  createHostShell()
}

contextBridge.exposeInMainWorld("desktopNative", {
  shellReady: () => shellReady,
  setLayoutState,
  navigationVisit: (location: DesktopNavigationLocation) => history?.visit(location),
  navigationForgetConversation: (conversationId: string) => history?.forgetConversation(conversationId),
  setNavigationHandler: (handler: (location: DesktopNavigationLocation) => Promise<void>) => {
    navigationHandler = handler
    const unregister = history?.setNavigateHandler(handler)
    return () => {
      if (navigationHandler === handler) navigationHandler = null
      unregister?.()
    }
  },
  extensionConversation: (conversationId: string) => extensionUi?.setConversation(conversationId),
  activeRepository: (value: ActiveRepository) => {
    // Only a changed repository produces a Host event, irrespective of
    // conversation navigation within that same repository.
    const current = activeRepositories.current()
    if (current && current.repositoryPath.toLowerCase() === value.repositoryPath.toLowerCase()) {
      activeRepositories.publish(value)
      return
    }
    const revision = ++activeRepositoryRevision
    void ipcRenderer.invoke("desktop:active-repository", value).then((result: Result) => {
      if (revision !== activeRepositoryRevision || result.error !== null) {
        if (result.error !== null) console.error("Host active repository handoff failed", result.error)
        return
      }
      activeRepositories.publish(value)
    }).catch(cause => console.error("Host active repository handoff failed", cause))
  },
  extensionSetup: (request: { extensionId: string;
    method: "status" | "test" | "connect" | "disconnect" |
      "ensure_key" | "start" | "login" | "stop";
    tunnelId?: string; apiKey?: string }): Promise<Result> =>
    ipcRenderer.invoke("desktop:extension-setup", request),
  openSetupLink: (url: string): Promise<Result> => ipcRenderer.invoke("desktop:setup-open-link", url),
  openSetupFolder: (): Promise<Result> => ipcRenderer.invoke("desktop:setup-open-extension-folder"),
  chooseRepository: (): Promise<string | null> => ipcRenderer.invoke("desktop:choose-repository"),
  openRepository: (path: string): Promise<Result<true>> => ipcRenderer.invoke("desktop:open-repository", path),
  copyText: (value: string): Promise<Result<true>> => ipcRenderer.invoke("desktop:copy-text", value),
})
contextBridge.exposeInMainWorld("hostViewRegistry", {
  register: (view: EmbeddedViewContribution) => {
    const owner = [workspaceContributions, contributions].find(candidate => candidate.accepts(view.extensionId))
    if (!owner) throw error("register_view", "Unexpected embedded contribution", [{ plugin_id: view.extensionId }])
    owner.register(view)
    if (owner === contributions) ipcRenderer.send("desktop:extension-lifecycle", {
      extensionId: view.extensionId, switchLifecycle: view.switchLifecycle ?? "dispose",
    })
  },
  registerBuffer(extensionId: string, listener: (value: ActiveRepository) => void) {
    // A retained view can finish its lazy React mount while parked. It still
    // owns its Host subscription even when another extension is visible.
    if (contributions.current() !== extensionId && !contributions.isRetained(extensionId))
      throw error("register_buffer", "Extension does not own a mounted view")
    return activeRepositories.register(extensionId, listener)
  },
})
