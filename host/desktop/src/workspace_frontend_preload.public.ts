import { contextBridge, ipcRenderer } from "electron"
import { INLINE_CLIPBOARD_CHARS, copyTextWithChunks } from "../../renderer/src/clipboard_stream.shared_leaf.js"
import type { Conversation, Result, DesktopNavigationLocation } from "@hh/desktop-protocol/types"
import { normalize_error } from "@hh/error-contract"
import updateCss from "../../renderer/src/desktop_update.css"
import { extensionIcon } from "../../renderer/src/extension_icon.shared_leaf.js"

type IconEntry = { id: string; icon: string; iconUrl?: string }
let iconCatalog: Promise<IconEntry[]> | undefined
let iconRevision = 0
const iconListeners = new Set<() => void>()
ipcRenderer.on("desktop:workspace-frontend-icon-catalog-changed", () => {
  iconRevision++
  iconCatalog = undefined
  for (const listener of iconListeners) listener()
})
function getIconCatalog() {
  if (!iconCatalog) {
    const pending = (async () => {
      const result: Result<IconEntry[]> = await ipcRenderer.invoke("desktop:workspace-frontend-vendor", { action: "icon-catalog" })
      if (result.error) throw result.error
      if (!Array.isArray(result.value)) throw new Error("Invalid icon catalog")
      return result.value
    })()
    iconCatalog = pending
    void pending.catch(() => { if (iconCatalog === pending) iconCatalog = undefined })
  }
  return iconCatalog
}

const vendorAction = async (request: object): Promise<void> => {
  const result: Result<true> = await ipcRenderer.invoke("desktop:workspace-frontend-vendor", request)
  if (result.error) throw result.error
  if (result.value !== true) throw new Error("Host vendor action was not acknowledged")
}

type OverviewPresentation = { visible: boolean; html: string; title: string }
let overviewPresentation: OverviewPresentation | undefined
const overviewListeners = new Set<(value: OverviewPresentation) => void>()
let restoreHistory: ((location: DesktopNavigationLocation) => Promise<void>) | undefined
let headerActions: { newChat(): void | Promise<void> } | undefined
ipcRenderer.on("desktop:workspace-frontend-header-action", (_event, id: string, action: string) => {
  void (async () => {
    try {
      if (action !== "new-chat" || !headerActions) throw new Error("Header action unavailable")
      await headerActions.newChat()
      ipcRenderer.send("desktop:workspace-frontend-history-result", id, { value: true, error: null })
    } catch (cause) {
      ipcRenderer.send("desktop:workspace-frontend-history-result", id, { value: null,
        error: normalize_error(cause, { source: "workspace_frontend", operation: "header_action" }) })
    }
  })()
})
ipcRenderer.on("desktop:workspace-frontend-history-restore", (_event, id: string, location: DesktopNavigationLocation) => {
  void (async () => {
    try {
      if (!restoreHistory) throw new Error("Workspace navigation is not ready")
      await restoreHistory(location)
      ipcRenderer.send("desktop:workspace-frontend-history-result", id, { value: true, error: null })
    } catch (cause) {
      ipcRenderer.send("desktop:workspace-frontend-history-result", id, { value: null,
        error: normalize_error(cause, { source: "workspace_frontend", operation: "history_restore" }) })
    }
  })()
})
ipcRenderer.on("desktop:workspace-frontend-overview-present", (_event, value: OverviewPresentation) => {
  overviewPresentation = value
  for (const receive of overviewListeners) receive(value)
})

// The embedded workspace owns its document and domain HTTP transport. Only
// the small, authenticated OS capability surface crosses the native boundary.
contextBridge.exposeInMainWorld("desktopNative", {
  setHeaderActions: (actions: { newChat(): void | Promise<void> }) => {
    headerActions = actions
    return () => { if (headerActions === actions) headerActions = undefined }
  },
  navigationVisit: (location: DesktopNavigationLocation) => { void vendorAction({ action: "history-visit", location }).catch(console.error) },
  navigationForgetConversation: (conversationId: string) => { void vendorAction({ action: "history-forget", conversationId }).catch(console.error) },
  setLanguage: (locale: "vi" | "en") => { void vendorAction({ action: "language", locale }).catch(console.error) },
  setNavigationHandler: (handler: (location: DesktopNavigationLocation) => Promise<void>) => {
    restoreHistory = handler
    return () => { if (restoreHistory === handler) restoreHistory = undefined }
  },
  overviewAction: (action: string) => vendorAction({ action: "overview", overviewAction: action }),
  onOverviewPresentation: (receive: (value: OverviewPresentation) => void) => {
    overviewListeners.add(receive)
    if (overviewPresentation) receive(overviewPresentation)
    return () => { overviewListeners.delete(receive) }
  },
  conversationCatalog: (rows: Conversation[], paths?: string[]) => {
    void vendorAction({ action: "catalog", rows, paths }).catch(console.error)
    return true
  },
  extensionConversation: async (conversationId: string) => {
    await vendorAction({ action: "select", conversationId }); return true
  },
  selectDraftRepository: (repositoryPath: string) => {
    void vendorAction({ action: "draft", repositoryPath }).catch(console.error)
    return true
  },
  vendorConversations: {
    subscribe: (listener: () => void) => {
      iconListeners.add(listener)
      return () => { iconListeners.delete(listener) }
    },
    async mountIcon(extensionId: string, slotId: string) {
      const revision = iconRevision
      const slot = document.getElementById(slotId)
      if (location.pathname !== "/navigation.html" || !slot?.classList.contains("hh-vendor-navigation-icon")
        || slot.getAttribute("aria-label") !== extensionId) return
      const entries = await getIconCatalog()
      if (revision !== iconRevision || document.getElementById(slotId) !== slot
        || slot.getAttribute("aria-label") !== extensionId) return
      const entry = entries.find(item => item.id === extensionId)
      slot.replaceChildren(extensionIcon(entry?.icon ?? "extension", entry?.iconUrl))
      slot.removeAttribute("title")
    },
    open: (conversation: Conversation) => vendorAction({ action: "open",
      conversationId: conversation.id, extensionId: conversation.chat_vendor?.extension_id }),
    createFrom: (conversation: Conversation) => vendorAction({ action: "create",
      conversationId: conversation.id, extensionId: conversation.chat_vendor?.extension_id }),
  },
  chooseRepository: (): Promise<string | null> => ipcRenderer.invoke("desktop:choose-repository"),
  openRepository: (path: string): Promise<Result<true>> => ipcRenderer.invoke("desktop:open-repository", path),
  copyText: (value: string): Promise<Result<true>> => value.length <= INLINE_CLIPBOARD_CHARS
    ? ipcRenderer.invoke("desktop:copy-text", value)
    : copyTextWithChunks(value, request => ipcRenderer.invoke("desktop:copy-text-chunks", request)),
})

// Readiness is an explicit one-shot receipt, not a polling loop. The guest
// boot must commit both the actual workspace view and the control initial ACK.
window.addEventListener("DOMContentLoaded", () => {
  const element = document.documentElement
  const navigationOnly = location.pathname === "/navigation.html"
  const chatOnly = location.pathname === "/chat-container.html"
  // Keep the original icon artwork, sizing and position. Only the click
  // crosses the native boundary; state and side effects stay with Host.
  const style = document.createElement("style")
  style.textContent = updateCss
  document.head.append(style)
  const update = document.createElement("button")
  update.id = "hh-host-update-button"; update.type = "button"
  update.title = "Kiểm tra cập nhật Harness"
  update.setAttribute("aria-label", update.title)
  update.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v13m-5-5 5 5 5-5M5 21h14"/></svg>'
  update.disabled = true
  update.addEventListener("click", () => void vendorAction({ action: "chrome-update" }).catch(console.error))
  // The physical rail and update control now belong exclusively to Host.
  ipcRenderer.on("desktop:workspace-frontend-chrome", (_event, value: {
    rightOpen: boolean; update: { phase: string; title: string; busy: boolean }
  }) => {
    element.dataset.workspaceRightPanelOpen = String(value.rightOpen)
    update.dataset.updatePhase = value.update.phase
    update.title = value.update.title
    update.setAttribute("aria-label", update.title)
    update.setAttribute("aria-busy", String(value.update.busy))
    update.disabled = false
  })
  const inspect = () => {
    const failed = element.dataset.desktopStartupError === "true" || element.dataset.workspaceControlError === "true"
    const ready = navigationOnly ? element.dataset.workspaceNavigationReady === "true"
      : element.dataset.desktopReady === "true" && element.dataset.workspaceControlReady === "true"
    if (!failed && !ready) return
    observer.disconnect()
    ipcRenderer.send("desktop:workspace-frontend-ready", ready && !failed)
  }
  const observer = new MutationObserver(inspect)
  observer.observe(element, { attributes: true, attributeFilter: ["data-desktop-startup-error", "data-desktop-ready", "data-workspace-navigation-ready", "data-workspace-control-ready", "data-workspace-control-error"] })
  inspect()
}, { once: true })
