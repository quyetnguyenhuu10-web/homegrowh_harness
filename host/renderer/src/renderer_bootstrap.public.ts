import { isChatUIProps, isChatUIAction } from "@hh/desktop-protocol"
import type { ChatUISnapshot, ChatUIEvent, OverviewContribution, OverviewSummary } from "@hh/desktop-protocol/types"
import type { RendererTransport } from "./renderer_transport.contract.js"
import { INLINE_CLIPBOARD_CHARS, copyTextWithChunks } from "./clipboard_stream.shared_leaf.js"
import { createVendorConversationOwner } from "./vendor_conversations.owner.js"
import { extensionIcon } from "./extension_icon.shared_leaf.js"
import { originalIcon, originalOverview } from "./extension_presentation.shared_leaf.js"
import { error, object, type Result, type DesktopNavigationLocation, type DesktopPanelState,
  type EmbeddedViewContribution } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { installHostLayoutOwner } from "./host_panel_layout.owner.js"
import { installWorkspaceFrameOwner, installWorkspaceUpdateControls, WORKSPACE_FRAME_SLOTS, type WorkspaceFrameState } from "./workspace_frame.owner.js"
import { installNavigationHistoryOwner } from "./navigation_history.owner.js"
import hostCss from "./desktop_shell.css"
import frameCss from "./workspace_frame.css"
import applicationRailCss from "./application_rail.css"
import navigationCss from "./navigation_history.css"
import panelCss from "./extension_panel.css"
import renderIsolationCss from "./host_panel_render_isolation.css"
import extensionCss from "./extension_workspace.css"
import extensionTabsCss from "./extension_tabs.css"
import updateCss from "./desktop_update.css"
import { installDesktopUpdateViewOwner } from "./desktop_update_view.owner.js"
import type { DesktopUpdateStatus as UpdateStatus } from "./desktop_update.contract.js"
import extensionNotificationCss from "./extension_notifications.css"
import { createViewContributionOwner } from "./view_contributions.owner.js"
import overviewCss from "./overview_panel.css"
import { createOverviewPanel } from "./overview_panel.owner.js"
import { createExtensionWorkspace } from "./extension_workspace.owner.js"
import { createExtensionSurfaceRenderer } from "./extension_surface_renderer.owner.js"
import type { ExtensionBrowserState } from "./extension_surface.contract.js"
import { createExtensionNotifications } from "./extension_notifications.owner.js"
import { createExtensionTabs } from "./extension_tabs.owner.js"
import { createActiveRepositoryBuffer } from "./active_repository_buffer.owner.js";
import type { ActiveRepository } from "./active_repository_buffer.owner.contract.js";
import type { Conversation } from "@hh/desktop-protocol/types"
import { createHostLanguageOwner } from "./language_owner.js";
import type { HostLanguage } from "./language_owner.contract.js";
import { installRightPanelHeaderToggle } from "./right_panel_header.owner.js"
import { createHostOverlayStack, HOST_OVERLAY_LAYER } from "./host_overlay_stack.owner.js"
import type { HostOverlayHandle } from "./host_overlay_stack.contract.js"
import { createChatSurfaceWebviewOwner } from "./chat_surface_webview.owner.js"
import { installDesktopApplicationLayout } from "./desktop_application_layout.owner.js"
import { installWorkspaceHeader, type WorkspaceHeaderState } from "./workspace_header.owner.js"
import type { ChatSurfaceDescriptor, ChatSurfaceNavigationIntent } from "@hh/desktop-protocol/types"

type DesktopUpdateStatus = UpdateStatus<HHError>

export function createHostRenderer(transport: RendererTransport) {

let resolveShell!: () => void
const shellReady = new Promise<void>(done => { resolveShell = done })
// Chat Workspace owns its durable language in databaseRoot/tmp/chat-workspace-ui.json.
// Until its bootstrap arrives, use the default rather than stale localStorage.
const languageOwner = createHostLanguageOwner("vi")
transport.on("desktop:application-language", (_event, value: unknown) => {
  if (value === "vi" || value === "en") languageOwner.set(value)
})
const chatUISnapshots = new Map<string, ChatUISnapshot[]>()
// Native viewport IDs are Workspace-owned and may change on conversation switch.
// Bind the actual allocation to the scoped source by DOM containment, never by ID spelling.
const chatUINativeSurfaces = new Map<string, string>()
const publishChatUI = (extensionId: string) => {
  void chatSurfaceResult<true>("desktop:chat-surface-ui-state", { extensionId,
    slotId: chatUISlots.get(extensionId), surfaceId: chatUINativeSurfaces.get(extensionId),
    snapshots: chatUISnapshots.get(extensionId) ?? [],
  }).catch(cause => extensionUi?.report(cause))
}
const vendorConversations = createVendorConversationOwner({ error, uiProtocol: { isChatUIProps, isChatUIAction },
  publishUI(extensionId, snapshots) {
    chatUISnapshots.set(extensionId, snapshots); publishChatUI(extensionId)
    if (!snapshots.length) chatUISnapshots.delete(extensionId)
  },
  request: (extensionId, action, input) => transport.invoke("desktop:vendor-conversation",
    { ...input, method: "vendor_conversation", action, extensionId }),
  publishTabTitle: (extensionId, title) => window.dispatchEvent(new CustomEvent(
    "hh:extension-tab-metadata", { detail: { extensionId, title } })),
  captureSelection(extensionId, conversation) {
    // Background retained vendor views must not select a repository.
    if (extensionUi?.activeExtension() !== extensionId) return undefined
    const intent = activeRepositories.selectionRevision()
    return () => {
      if (extensionUi?.activeExtension() !== extensionId || intent !== activeRepositories.selectionRevision()) return
      void selectActiveConversation(conversation.id).catch(cause => extensionUi?.report(cause))
    }
  },
})
window.addEventListener("hh:extension-catalog-changed", () => {
  vendorConversations.refresh()
  transport.send("desktop:workspace-frontend-icon-catalog-changed")
})
const requestedVendorConversations = new Map<string, string>()
// The Host-authorized outlet ties a React vendor island to exactly its native
// chat surface. A parked extension keeps the same identity until disposal.
const chatUISlots = new Map<string, string>()
const vendorSidebarSlots = new Map<string, {
  surfaceId: string; conversationId: string; extensionId: string
}>()
let nextVendorSurface = 0
const contributions = createViewContributionOwner({ language: languageOwner,
  protocol: { error, object, normalizeError: normalize_error },
  conversationScope: (id, outlet) => {
    let inline: HTMLElement | undefined
    // The native Chat guest fills the same outlet as the vendor's Host DOM.
    // UI contributions are rendered INSIDE that native compositor layer.
    // Account/navigation overlays still hide (not destroy) the guest.
    let presentation: import("@hh/desktop-protocol/types").VendorConversationPresentation = "chat"
    const applyPresentation = () => {
      if (!inline) return
      inline.style.top = "0"
      inline.style.visibility = presentation === "overlay" ? "hidden" : "visible"
    }
    const scope = vendorConversations.scope(id, requestedVendorConversations.get(id), () => {
      if (!outlet.isConnected) throw error("vendor_conversation", "Extension outlet is no longer mounted")
      inline = document.createElement("section")
      inline.id = `hh-vendor-inline-${++nextVendorSurface}`
      inline.className = "hh-vendor-inline-outlet"
      inline.style.cssText = "position:absolute;top:0;right:0;bottom:0;left:0;width:100%;height:auto;min-width:0;min-height:0;overflow:hidden;z-index:0;isolation:isolate"
      chatUISlots.set(id, inline.id)
      publishChatUI(id)
      applyPresentation()
      outlet.append(inline)
      // Contributions registered before this allocation are already buffered.
      return { extensionId: id, surfaceId: inline.id, slotId: inline.id }
    }, mode => { presentation = mode; applyPresentation() })
    return { api: scope.api, dispose() {
      try { scope.dispose() }
      finally {
        if (inline && chatUISlots.get(id) === inline.id) chatUISlots.delete(id)
        inline?.remove()
      }
    } }
  } })
const activeRepositories = createActiveRepositoryBuffer(cause => extensionUi?.report(cause))
const workspaceContributions = createViewContributionOwner({ runtimeId: "hh-host-workspace-content",
  protocol: { error, object, normalizeError: normalize_error },
  slotIds: { topbar: "hh-host-workspace-topbar", ...WORKSPACE_FRAME_SLOTS }, language: languageOwner })
let workspaceFrame: ReturnType<typeof installWorkspaceFrameOwner> | null = null
let disposeWorkspaceFrontend: (() => void) | undefined
let extensionUi: ReturnType<typeof createExtensionWorkspace> | null = null
let overviewUi: ReturnType<typeof createOverviewPanel> | null = null
let history: ReturnType<typeof installNavigationHistoryOwner> | null = null
let updateUi: ReturnType<typeof installDesktopUpdateViewOwner> | null = null
let navigationHandler: ((location: DesktopNavigationLocation) => Promise<void>) | null = null
let rightPanelOverlay: HostOverlayHandle | null = null
let dismissHostOverlayFromNativeChild: (() => void) | null = null

// Host owns selection and projects repository membership from the accepted
// Workspace catalog, never from transcript rows or per-selection HTTP calls.
const syncExtensionSelection = () => {
  const current = activeRepositories.current()
  extensionUi?.setConversation(current?.conversationId ?? "", current?.conversationId === null ? current.repositoryPath : undefined, current?.repositoryPath)
}
let vendorProjectionSignature:string|undefined
let vendorProjectionPaths=new Set<string>()
const acceptConversationCatalog = (conversations: Conversation[], paths?: string[], expectedRevision?: number) => {
  if (!Array.isArray(conversations) || !conversations.every(row => object(row) && typeof row.id === "string"
    && typeof row.repositoryPath === "string" && typeof row.title === "string")
    || paths !== undefined && (!Array.isArray(paths) || !paths.every(path => typeof path === "string")))
    throw error("active_repository", "Workspace returned invalid conversation catalog")
  if (!activeRepositories.replaceCatalog(conversations, paths, expectedRevision)) return false
  syncExtensionSelection()
  vendorConversations.refresh(conversations)
  if(paths!==undefined)vendorProjectionPaths=new Set(paths)
  for(const row of conversations)vendorProjectionPaths.add(row.repositoryPath)
  const signature=JSON.stringify([[...vendorProjectionPaths].sort(),conversations.filter(row=>row.chat_vendor)
    .map(row=>[row.id,row.repositoryPath,row.title,row.chat_vendor?.extension_id]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))])
  if(signature!==vendorProjectionSignature){
    vendorProjectionSignature=signature
    void transport.invoke("desktop:vendor-projection-refresh").then((result:Result)=>{
      if(result.error)throw result.error
    }).catch(cause=>{
      if(vendorProjectionSignature===signature)vendorProjectionSignature=undefined
      extensionUi?.report(cause)
    })
  }
  return true
}
let catalogRecovery: Promise<void> | undefined
const recoverConversationCatalog = () => {
  if (catalogRecovery) return catalogRecovery
  const revision = activeRepositories.catalogRevision()
  const task = (async () => {
    const result: Result = await transport.invoke("desktop:chat-request", { method: "bootstrap" })
    if (result.error) throw result.error
    if (!object(result.value) || !Array.isArray(result.value.conversations))
      throw error("active_repository", "Workspace returned invalid catalog snapshot")
    acceptConversationCatalog(result.value.conversations as Conversation[], result.value.repositoryPaths as string[] | undefined, revision)
  })().finally(() => { if (catalogRecovery === task) catalogRecovery = undefined })
  catalogRecovery = task
  return task
}
const selectActiveConversation = async (conversationId: string): Promise<boolean> => {
  const known = activeRepositories.select(conversationId)
  const intent = activeRepositories.selectionRevision()
  syncExtensionSelection()
  // One-shot recovery only for a missing link (e.g. promotion before SSE).
  if (!known) await recoverConversationCatalog()
  return intent === activeRepositories.selectionRevision() && activeRepositories.current()?.conversationId === conversationId
}

const chatSurfaceResult = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
  const response: Result<T> = await transport.invoke(channel, ...args)
  if (response.error) throw response.error
  return response.value as T
}
const chatSurfaceWebviews = createChatSurfaceWebviewOwner({
  allocate: async descriptor => {
    let owner: string | undefined
    if (descriptor.kind === "vendor") {
      const viewport = document.getElementById(descriptor.slotId)
      owner = [...chatUISlots].find(([id, slotId]) => contributions.ownsView(id)
        && !!viewport && document.getElementById(slotId)?.contains(viewport))?.[0]
      if (!owner) throw error("chat_ui_bind", "Native vendor viewport has no mounted contribution owner")
      chatUINativeSurfaces.set(owner, descriptor.surfaceId)
      publishChatUI(owner)
    }
    try {
      return await chatSurfaceResult<{ src: string; partition: string }>("desktop:chat-surface-open", descriptor)
    } catch (cause) {
      if (owner && chatUINativeSurfaces.get(owner) === descriptor.surfaceId) chatUINativeSurfaces.delete(owner)
      throw cause
    }
  },
  awaitReady: async surfaceId => {
    await chatSurfaceResult<true>("desktop:chat-surface-await-ready", surfaceId)
  },
  release: async surfaceId => {
    try { await chatSurfaceResult<true>("desktop:chat-surface-close", surfaceId) }
    finally {
      for (const [id, current] of chatUINativeSurfaces)
        if (current === surfaceId) chatUINativeSurfaces.delete(id)
    }
  },
  overviewReserve: async (surfaceId, pixels) => {
    await chatSurfaceResult<boolean>("desktop:chat-surface-overview-reserve", surfaceId, pixels)
  },
  geometry: async (surfaceId, rect) => {
    await chatSurfaceResult<boolean>("desktop:chat-surface-geometry", surfaceId, rect)
  },
})

// Host owns only a native outlet lease. No Workspace React delegate or portal
// is needed when the independent frontend is mounted.
let disposeIndependentVendorSurfaces: (() => void) | undefined
function installIndependentVendorSurfaces() {
  type Lease = { id: string; conversationId: string; opening: Promise<void> }
  const leases = new Map<string, Lease>()
  let sequence = 0, live = true
  const close = (slot: string, conversationId?: string) => {
    const lease = leases.get(slot)
    if (!lease || conversationId && lease.conversationId !== conversationId) return
    leases.delete(slot)
    return chatSurfaceWebviews.close(lease.id)
  }
  const unregister = vendorConversations.register({
    async open(conversation, surface) {
      if (!live || conversation.chat_vendor?.extension_id !== surface.extensionId
        || chatUISlots.get(surface.extensionId) !== surface.slotId
        || !document.getElementById(surface.slotId)?.isConnected)
        throw error("vendor_inline", "Invalid Host extension surface")
      const previous = leases.get(surface.surfaceId)
      if (previous?.conversationId === conversation.id) return previous.opening
      const id = "hh-vendor-process:" + (++sequence)
      const lease: Lease = { id, conversationId: conversation.id, opening: Promise.resolve() }
      leases.set(surface.surfaceId, lease)
      lease.opening = (async () => {
        if (previous) await chatSurfaceWebviews.close(previous.id)
        if (!live || leases.get(surface.surfaceId) !== lease)
          throw error("vendor_inline", "Surface activation superseded")
        await chatSurfaceWebviews.open({ surfaceId: id, slotId: surface.slotId,
          conversationId: conversation.id, kind: "vendor" })
        if (!live || leases.get(surface.surfaceId) !== lease)
          throw error("vendor_inline", "Surface activation superseded")
      })().catch(async cause => {
        if (leases.get(surface.surfaceId) === lease) leases.delete(surface.surfaceId)
        await chatSurfaceWebviews.close(id).catch(() => undefined)
        throw cause
      })
      return lease.opening
    },
    close(surfaceId, conversationId) {
      void close(surfaceId, conversationId)?.catch(cause => extensionUi?.report(cause))
    },
  })
  // The independent Workspace document cannot hear Host DOM events.
  const railVisible = () => document.getElementById("hh-host-panel")?.dataset.railVisible === "true"
  const openPanel = () => setLayoutState({ panel: "ready", rail: railVisible() })
  const closePanel = () => setLayoutState({ panel: "closed", rail: railVisible() })
  const toggle = (event: Event) => {
    const open = (event as CustomEvent<{ open?: boolean }>).detail?.open
    if (typeof open !== "boolean") return
    window.dispatchEvent(new Event(open ? "hh:extension-expand" : "hh:extension-collapse"))
    if (!open) window.dispatchEvent(new Event("hh:extension-close-panel"))
  }
  window.addEventListener("hh:host-right-panel-toggle", toggle)
  window.addEventListener("hh:extension-open-panel", openPanel)
  window.addEventListener("hh:extension-close-panel", closePanel)
  disposeIndependentVendorSurfaces = () => {
    live = false; unregister()
    window.removeEventListener("hh:host-right-panel-toggle", toggle)
    window.removeEventListener("hh:extension-open-panel", openPanel)
    window.removeEventListener("hh:extension-close-panel", closePanel)
    for (const slot of leases.keys()) void close(slot)?.catch(() => undefined)
  }
}
transport.on("desktop:workspace-frontend-vendor", (_event, request: unknown) => {
  if (!disposeIndependentVendorSurfaces || !object(request) || typeof request.requestId !== "string") return
  const requestId = request.requestId
  void (async () => {
    try {
      if (request.action === "icon-catalog") {
        const result: Result = await transport.invoke("desktop:extensions-list")
        if (result.error) throw result.error
        const entries = (result.value as { id: string; icon: string; iconUrl?: string }[]).map(
          ({ id, icon }) => ({ id, icon:"extension", iconUrl:icon }))
        transport.send("desktop:workspace-frontend-vendor-result", requestId, { value: entries, error: null })
        return
      } else if (request.action === "catalog") {
        if (!Array.isArray(request.rows)) throw error("vendor_catalog", "Invalid catalog")
        acceptConversationCatalog(request.rows as Conversation[], request.paths as string[] | undefined)
      } else if (request.action === "select") {
        if (typeof request.conversationId !== "string") throw error("vendor_select", "Invalid conversation")
        await selectActiveConversation(request.conversationId)
      } else if (request.action === "draft") {
        if (typeof request.repositoryPath !== "string") throw error("vendor_select", "Invalid repository")
        activeRepositories.selectDraft(request.repositoryPath); syncExtensionSelection()
      } else if (request.action === "history-visit") {
        if (!object(request.location) || typeof request.location.conversationId !== "string"
          || !["home", "mcp", "personalization"].includes(String(request.location.view)))
          throw error("workspace_history", "Invalid navigation location")
        history?.visit(request.location as DesktopNavigationLocation)
      } else if (request.action === "history-forget") {
        if (typeof request.conversationId !== "string") throw error("workspace_history", "Invalid conversation")
        history?.forgetConversation(request.conversationId)
      } else if (request.action === "language") {
        if (request.locale !== "vi" && request.locale !== "en") throw error("workspace_language", "Invalid locale")
        if (!disposeIndependentVendorSurfaces) languageOwner.set(request.locale)
      } else if (request.action === "overview") {
        if (typeof request.overviewAction !== "string" || !overviewUi)
          throw error("workspace_overview", "Invalid Overview action")
        await overviewUi.dispatchAction(request.overviewAction)
      } else if (request.action === "chrome-right" || request.action === "chrome-update") {
        const id = request.action === "chrome-right" ? "hh-host-right-toggle" : "hh-host-update-button"
        const button = document.getElementById(id)
        if (!(button instanceof HTMLButtonElement)) throw error("workspace_chrome", "Host control unavailable")
        button.click()
      } else if (request.action === "open" || request.action === "create") {
        if (typeof request.extensionId !== "string" || typeof request.conversationId !== "string")
          throw error("vendor_conversation", "Invalid conversation identity")
        const checked: Result = await transport.invoke("desktop:vendor-conversation", {
          method: "vendor_conversation", action: "authorize", extensionId: request.extensionId,
          conversationId: request.conversationId })
        if (checked.error) throw checked.error
        if (!object(checked.value) || checked.value.id !== request.conversationId
          || !object(checked.value.chat_vendor) || checked.value.chat_vendor.extension_id !== request.extensionId)
          throw error("vendor_conversation", "Invalid authorization receipt")
        if (request.action === "open") await desktopNative.vendorConversations.open(checked.value as Conversation)
        else await desktopNative.vendorConversations.createFrom(checked.value as Conversation)
      } else throw error("vendor_conversation", "Unsupported frontend action")
      transport.send("desktop:workspace-frontend-vendor-result", requestId, { value: true, error: null })
    } catch (cause) {
      transport.send("desktop:workspace-frontend-vendor-result", requestId, { value: null,
        error: normalize_error(cause, { source: "desktop", operation: "vendor_conversation" }) })
    }
  })()
})

transport.on("desktop:chat-surface-navigation", (_event, value: unknown) => {
  if (!object(value) || typeof value.surfaceId !== "string" || !object(value.intent)
    || value.intent.type !== "new_conversation" || typeof value.intent.repositoryPath !== "string")
    return
  window.dispatchEvent(new CustomEvent("hh:chat-surface-navigation", {
    detail: { surfaceId: value.surfaceId, intent: value.intent as ChatSurfaceNavigationIntent },
  }))
})
const promotedSurfaceListeners = new Set<(value: { surfaceId: string; conversationId: string }) => void>()
transport.on("desktop:chat-surface-promoted", (_event, value: unknown) => {
  if (!object(value) || typeof value.surfaceId !== "string" || typeof value.conversationId !== "string") return
  const promoted = { surfaceId: value.surfaceId, conversationId: value.conversationId }
  for (const listener of promotedSurfaceListeners) listener(promoted)
})
transport.on("desktop:chat-surface-escape", () => {
  if (document.documentElement.dataset.hhHostNativeEscapeCapture === "true")
    dismissHostOverlayFromNativeChild?.()
})
transport.on("desktop:chat-surface-overview-action", (_event, action: unknown) => {
  if (typeof action !== "string") return
  const original = document.getElementById("hh-overview-panel")
  if (!original || original.hidden) return
  for (const element of original.querySelectorAll<HTMLButtonElement>("button[data-hh-overview-action]")) {
    if (element.dataset.hhOverviewAction === action) { element.click(); return }
  }
})
transport.on("desktop:chat-surface-ui-action", (_event, value: unknown) => {
  if (!object(value) || typeof value.extensionId !== "string" || typeof value.slotId !== "string"
    || !object(value.event) || !contributions.ownsView(value.extensionId)) return
  const id = value.extensionId
  const sidebar = vendorSidebarSlots.get(value.slotId)
  const dispatch = () => {
    try { vendorConversations.dispatchUI(id, value.event as ChatUIEvent) }
    catch (cause) { extensionUi?.report(cause) }
  }
  if (sidebar?.extensionId === id) {
    const page = document.getElementById(value.slotId)?.closest<HTMLElement>(".hh-owner-page")
    if (!page || page.hidden || page.inert) return
    // Account/navigation controllers live in the original contribution, not this sidebar.
    if (object(value.event.intent) && value.event.intent.action === "select") {
      void (async () => {
        if (!extensionUi) return
        if (!await selectActiveConversation(sidebar.conversationId)) return
        await extensionUi.openInstalled(id)
        if (contributions.current() === id) dispatch()
      })().catch(cause => extensionUi?.report(cause))
    } else dispatch()
  } else if (contributions.current() === id && chatUISlots.get(id) === value.slotId) dispatch()
})
transport.on("desktop:app-update-status", (_event, value: DesktopUpdateStatus) => {
  updateUi?.status(value)
})
transport.on("desktop:update-overlay-action", (_event, action: unknown) => {
  if (typeof action === "string" && ["close", "action", "copy"].includes(action))
    window.dispatchEvent(new CustomEvent("hh:update-native-action", { detail: action }))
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
  const visible = state.panel !== "closed" || state.rail
  shell.dataset.rightPanelOpen = String(visible)
  const toggle = document.getElementById("hh-host-right-toggle")
  toggle?.setAttribute("aria-pressed", String(visible))
  toggle?.setAttribute("aria-expanded", String(visible))
  toggle?.setAttribute("aria-label", visible ? "Đóng Right Panel" : "Mở Right Panel")
  if ((state.panel !== "closed" || state.rail) && !extensionUi) throw error("layout_state", "Extension UI is not ready")
  // The Host owns panel visibility and therefore its overlay registration.
  if (visible) rightPanelOverlay?.activate()
  else rightPanelOverlay?.deactivate()
}

function createHostShell(): void {
  const root = document.getElementById("root")
  if (!root || document.getElementById("hh-host-shell")) return
  const styles = document.createElement("style")
  styles.id = "hh-host-layout-styles"
  styles.textContent = hostCss + "\n" + frameCss + "\n" + panelCss + "\n" + extensionCss + "\n" + extensionTabsCss
    + "\n" + extensionNotificationCss + "\n" + navigationCss + "\n" + overviewCss
    + "\n" + renderIsolationCss + "\n" + updateCss + "\n" + applicationRailCss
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
  // The private LAN entry is issued by the existing Workspace server. Keep
  // its bearer URL inside this trusted preload closure, not in the chat DOM.
  const remoteLinkButton = document.createElement("button")
  remoteLinkButton.id = "hh-host-remote-link"
  remoteLinkButton.type = "button"
  remoteLinkButton.hidden = true
  remoteLinkButton.textContent = "iPhone"
  remoteLinkButton.title = "Sao chép liên kết Remote Harness"
  remoteLinkButton.setAttribute("aria-label", "Sao chép liên kết Remote Harness")
  titlebar.append(remoteLinkButton)
  if (navigationHandler) history.setNavigateHandler(navigationHandler)
  shell.innerHTML = `
    <main class="hh-workspace-outlet" id="hh-host-workspace" aria-label="Workspace"></main>
    <div class="hh-right-panel-slot" id="hh-host-panel" aria-label="Plugin Right Panel"
      data-panel-phase="closed" data-rail-visible="false" data-shell-open="false">
      <div class="extension-workspace">
        <header class="hh-right-panel-header">
          <div id="hh-extension-tabs" class="hh-extension-tabs" role="tablist" aria-label="Extension tabs"></div>
        </header>
        <div id="hh-extension-content" class="extension-content">
          <section id="hh-extension-view" class="host-contributed-view" hidden></section>
        </div>
        <nav id="hh-extension-rail" class="extension-rail" aria-label="Extensions" hidden></nav>
      </div>
    </div>
    <div class="hh-right-panel-split" id="hh-host-panel-split" role="separator"
      aria-label="Thay đổi độ rộng Extensions" aria-orientation="vertical" tabindex="0">
      <span class="hh-right-panel-split-line" aria-hidden="true"></span>
    </div>
    <button id="hh-host-right-toggle" type="button" class="hh-right-panel-toggle"
      aria-label="Mở Right Panel" aria-expanded="false" aria-pressed="false" title="Right Panel"></button>`
  root.append(shell)
  installWorkspaceUpdateControls(topbar)
  updateUi = installDesktopUpdateViewOwner({
    normalizeError: normalize_error,
    language: languageOwner,
    async copyDiagnostic(json) {
      const response: Result<true> = await transport.invoke("desktop:copy-text", json)
      if (response.error) throw response.error
    },
    async presentNativeOverlay(open, html) {
      const response: Result<true> = await transport.invoke(
        "desktop:update-native-overlay", { open, html })
      if (response.error) throw response.error
    },
    async invoke(action) {
      const response: Result<DesktopUpdateStatus> = await transport.invoke("desktop:app-update", action)
      if (response.error) throw response.error
      if (!response.value) throw error("app_update", "Host did not return update state")
      return response.value
    },
  })
  // All Host-allocated overlay surfaces use this single owner; plugins have
  // no access to registration, Escape priority or Host modal policy.
  const overlayStack = createHostOverlayStack(document, layer => {
    // Chromium DOM-composited webviews obey Host z-index; preserve the
    // original Overview popup instead of hiding/cropping the chat renderer.
    const captureEscape = layer !== null && layer >= HOST_OVERLAY_LAYER.overview
    document.documentElement.dataset.hhHostNativeEscapeCapture = String(captureEscape)
    void chatSurfaceResult<true>("desktop:chat-surface-overlay-escape", captureEscape)
      .catch(cause => extensionUi?.report(cause))
    window.dispatchEvent(new Event("hh:host-overlay-state"))
  })
  dismissHostOverlayFromNativeChild = () => { overlayStack.dismissTopmost("escape") }
  rightPanelOverlay = overlayStack.register({
    id: "host:right-panel", layer: HOST_OVERLAY_LAYER.rightPanel,
    acceptEscape(event) {
      const target = event.target
      // The dock is not modal: an embedded editor, Chat composer or other
      // panel must receive its own Escape before the Host may close the dock.
      if (!(target instanceof Element)) return false
      const panel = document.getElementById("hh-host-panel")
      return (panel?.contains(target) === true &&
        !target.closest(".host-contributed-view, .hh-owner-page")) ||
        document.getElementById("hh-host-right-toggle")?.contains(target) === true
    },
    onDismiss() {
      // Close the physical Host panel without waiting on any plugin. Also
      // deliver the existing intent so the Chat Workspace can reconcile its
      // composer and retained tab state through its normal close handler.
      setLayoutState({ panel: "closed", rail: false })
      window.dispatchEvent(new window.CustomEvent("hh:host-right-panel-toggle",
        { detail: { open: false } }))
      document.getElementById("hh-host-right-toggle")?.focus()
    },
  })
  const disposePanelToggle = installRightPanelHeaderToggle(
    document.getElementById("hh-host-right-toggle") as HTMLButtonElement, setLayoutState)
  const dispose = installHostLayoutOwner(shell)
  const overviewSummaries=new Map<string,OverviewSummary>()
  const overviewListeners=new Set<()=>void>()
  let overviewRevision=0
  const refreshSummaries=()=>{
    const revision=++overviewRevision
    overviewSummaries.clear()
    for(const listener of overviewListeners)listener()
    for(const id of extensionUi?.overviewIds()??[])void extensionUi?.overviewSnapshot(id).then(value=>{
      if(revision!==overviewRevision||!object(value))return
      if(value.state==="ready"&&value.kind==="diff"&&typeof value.additions==="number"&&Number.isSafeInteger(value.additions)&&value.additions>=0&&
        typeof value.deletions==="number"&&Number.isSafeInteger(value.deletions)&&value.deletions>=0)
        overviewSummaries.set(id,{state:"ready",kind:"diff",additions:value.additions,deletions:value.deletions,...(typeof value.detail==="string"?{detail:value.detail}:{})})
      else if((value.state==="loading"||value.state==="unavailable"||value.state==="error")&&typeof value.message==="string")
        overviewSummaries.set(id,{state:value.state,message:value.message})
      for(const listener of overviewListeners)listener()
    }).catch(cause=>{if(revision===overviewRevision)extensionUi?.report(cause)})
  }
  window.addEventListener("hh:extension-context-changed",refreshSummaries)
  window.addEventListener("hh:extension-catalog-changed",refreshSummaries)
  overviewUi = createOverviewPanel({ views: {
    overviewSummary: id=>overviewSummaries.get(id),
    subscribeOverview(listener){overviewListeners.add(listener);return ()=>{overviewListeners.delete(listener)}},
  }, language: languageOwner, error,
    refreshSummaries,
    openExtension: id => extensionUi!.openFromOverview(id),
    openCatalog: () => extensionUi!.toggleCatalog(),
    report: cause => extensionUi!.report(cause),
    onPresentationChange: snapshot => {
      void chatSurfaceResult<true>("desktop:chat-surface-overview-present", snapshot)
        .catch(cause => extensionUi?.report(cause))
      if (disposeIndependentVendorSurfaces)
        transport.send("desktop:workspace-frontend-overview-present", snapshot)
    },
    overlay: { stack: overlayStack, layer: HOST_OVERLAY_LAYER.overview },
  })
  const surfaceResult = async <T,>(request: unknown): Promise<T> => {
    const result: Result<T> = await transport.invoke("desktop:extension-surface",request)
    if (result.error) throw result.error
    return result.value
  }
  const extensionSurfaces = createExtensionSurfaceRenderer({
    allocate: handle => surfaceResult({method:"allocate",handle}),
    async ready(handle) { if(await surfaceResult({method:"ready",handle})!==true) throw error("extension_surface","Missing ready receipt") },
    async geometry(handle,bounds) { if(await surfaceResult({method:"geometry",handle,bounds})!==true) throw error("extension_surface","Missing geometry receipt") },
    async close(handle) { if(await surfaceResult({method:"close",handle})!==true)throw error("extension_surface","Missing close receipt") },
    async browser(handle,action,url){if(await surfaceResult({method:"browser",handle,action,url})!==true)throw error("extension_surface","Missing browser receipt")},
    async browserRecent(){
      const result:Result=await transport.invoke("desktop:extensions-request",{id:"browser",endpoint:"recent_searches",input:{}})
      if(result.error)throw result.error
      if(!Array.isArray(result.value)||!result.value.every(item=>typeof item==="string"))throw error("browser_history","Invalid browser history response")
      return result.value
    },
  },cause=>extensionUi?.report(cause))
  const browserState=(_event:unknown,value:ExtensionBrowserState)=>extensionSurfaces.browserState(value)
  transport.on("desktop:extension-browser-state",browserState)
  extensionUi = createExtensionWorkspace({ list:()=>transport.invoke("desktop:extensions-list"), open:context=>transport.invoke("desktop:extensions-open",context), dispose:handle=>surfaceResult({method:"close",handle}).then(()=>undefined),
    request:(id,endpoint,input)=>transport.invoke("desktop:extensions-request",{id,endpoint,input}),
    catalog:()=>transport.invoke("desktop:extensions-catalog"),
    install:id=>transport.invoke("desktop:extensions-install",id),
    uninstall:id=>transport.invoke("desktop:extensions-uninstall",id),
    selectVendor:(handle,id,conversationId)=>transport.invoke("desktop:extension-surface",{method:"vendor-select",handle,id,conversationId}),
    repository:(id,conversationId,repositoryPath)=>transport.invoke("desktop:extensions-repository",{id,conversationId,repositoryPath}) }, extensionSurfaces,
    async raw => {
      const response: Result = await transport.invoke("desktop:copy-text", raw)
      if (response.error) throw response.error
      if (response.value !== true) throw error("extension_error_copy", "Clipboard did not confirm copy")
    }, entries => overviewUi!.setEntries(entries.map(entry=>({id:entry.id,installed:true,...originalIcon(entry),overview:originalOverview(entry.id)??(extensionUi?.overviewIds().includes(entry.id)?{enabled:true,label:entry.title,icon:"extension",summary:"text",action:"open-extension",target:entry.id}:undefined)}))), {
      async list() {
        const result: Result<string[]> = await transport.invoke("desktop:host-search-history", "list")
        if (result.error) throw result.error
        if (!Array.isArray(result.value) || !result.value.every(item => typeof item === "string"))
          throw error("host_search_history", "Invalid Host history response")
        return result.value
      },
      async remember(query: string) {
        const result: Result<string[]> = await transport.invoke("desktop:host-search-history", "remember", query)
        if (result.error) throw result.error
        if (!Array.isArray(result.value) || !result.value.every(item => typeof item === "string"))
          throw error("host_search_history", "Invalid Host history response")
        return result.value
      },
    }, { createTabs: createExtensionTabs,
      createNotifications: (content, copyRaw) => createExtensionNotifications(content, copyRaw, {
        isError: is_hh_error,
        normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }),
      }),
      overlays: overlayStack,
      overlayLayers: { catalogMenu: HOST_OVERLAY_LAYER.catalogMenu,
        tabSearchHistory: HOST_OVERLAY_LAYER.tabSearchHistory } })
  window.addEventListener("unload", () => {
    dismissHostOverlayFromNativeChild = null
    chatSurfaceWebviews.dispose()
    disposeIndependentVendorSurfaces?.(); disposeIndependentVendorSurfaces = undefined
    disposeWorkspaceFrontend?.(); disposeWorkspaceFrontend = undefined
    disposePanelToggle(); updateUi?.dispose(); updateUi = null; workspaceFrame?.dispose(); workspaceFrame = null
    window.removeEventListener("hh:extension-context-changed",refreshSummaries)
    window.removeEventListener("hh:extension-catalog-changed",refreshSummaries)
    transport.removeListener("desktop:extension-browser-state",browserState)
    overviewUi?.dispose(); extensionUi?.dispose(); dispose()
    contributions.clear(); contributions.disposeRetained()
    workspaceContributions.clear(); workspaceContributions.disposeLanguage()
    contributions.disposeLanguage(); history?.dispose(); topbar.remove(); remoteLinkButton.remove()
    rightPanelOverlay?.destroy(); rightPanelOverlay = null; overlayStack.destroy()
  }, { once: true })
  resolveShell()
  void transport.invoke("desktop:workspace-entry").then(async (response: unknown) => {
    if (!object(response) || !("value" in response) || !("error" in response))
      throw error("workspace_entry", "Default workspace Result is invalid")
    if (response.error !== null) throw response.error
    const entry: unknown = response.value
    if (!entry || typeof entry !== "object" || !("pluginId" in entry) || !("url" in entry)
      || typeof entry.pluginId !== "string" || typeof entry.url !== "string")
      throw error("mount_workspace", "Default workspace entry is invalid")
    if ("independentFrontend" in entry && entry.independentFrontend === true) {
      document.documentElement.dataset.independentWorkspace = "true"
      // Preserve original positions: the native guest mirrors only the
      // controls that fall inside its rectangle. Host retains their actions.
      const updateButton = document.getElementById("hh-host-update-button")!
      const publishChrome = () => transport.send("desktop:workspace-frontend-chrome", {
        rightOpen: shell.dataset.rightPanelOpen === "true",
        update: { phase: updateButton.dataset.updatePhase ?? "",
          title: updateButton.title, busy: updateButton.getAttribute("aria-busy") === "true" },
      })
      const chromeObserver = new MutationObserver(publishChrome)
      chromeObserver.observe(shell, { attributes: true, attributeFilter: ["data-right-panel-open"] })
      chromeObserver.observe(updateButton, { attributes: true, attributeFilter: ["data-update-phase", "title", "aria-busy"] })
      const chromeReady = () => {
        publishChrome()
        if (overviewUi) transport.send("desktop:workspace-frontend-overview-present", overviewUi.getPresentation())
      }
      transport.on("desktop:workspace-frontend-ready", chromeReady)
      installIndependentVendorSurfaces()
      const split = installDesktopApplicationLayout({
        outlet: document.getElementById("hh-host-workspace")!, topbar,
        visit(view) {
          const conversationId = activeRepositories.current()?.conversationId
          if (conversationId) history?.visit({ view, conversationId })
        },
        subscribeLocale: receive => languageOwner.subscribe(receive),
        async geometry(rect) {
          const receipt: Result<true> = await transport.invoke("desktop:application-layout", rect)
          if (receipt.error) throw receipt.error
          if (receipt.value !== true) throw error("workspace_frontend_geometry", "Missing native view geometry receipt")
        },
        async control(visible) {
          const receipt: Result<{ revision: number; visible: boolean }> = await transport.invoke("desktop:workspace-frontend-navigation", visible)
          if (receipt.error) throw receipt.error
          if (!receipt.value) throw error("workspace_frontend_navigation", "Missing renderer receipt")
          return receipt.value
        },
        onReady(receive) {
          const listener = (_event: unknown, ready: boolean) => receive(ready === true)
          transport.on("desktop:workspace-frontend-ready", listener)
          return () => { transport.removeListener("desktop:workspace-frontend-ready", listener) }
        },
        report: cause => extensionUi?.report(cause),
      })
      const stopHistory = history?.setNavigateHandler(async location => {
        // Only conversation selection belongs to Workspace. Application tabs
        // are restored entirely by the Host, without mounting UI there.
        if (activeRepositories.current()?.conversationId !== location.conversationId) {
          const result: Result<true> = await transport.invoke("desktop:workspace-frontend-history-restore", { ...location, view: "home" })
          if (result.error) throw result.error
          if (result.value !== true) throw error("workspace_history", "Missing navigation restore receipt")
        }
        split.setView(location.view)
      })
      window.addEventListener("unload", () => {
        chromeObserver.disconnect()
        transport.removeListener("desktop:workspace-frontend-ready", chromeReady)
        stopHistory?.()
      }, { once: true })
      const header = installWorkspaceHeader({
        outlet: split.chatPane,
        externalTitle: true,
        attachOverview: anchor => overviewUi!.attachHeader(anchor),
        async newChat() {
          const response: Result<true> = await transport.invoke("desktop:workspace-frontend-header-action", "new-chat")
          if (response.error) throw response.error
          if (response.value !== true) throw error("workspace_header", "Missing action receipt")
        },
        report: cause => extensionUi?.report(cause),
      })
      const receiveHeader = (_event: unknown, state: WorkspaceHeaderState) => {
        header.update(state)
      }
      transport.on("desktop:workspace-frontend-header-state", receiveHeader)
      disposeWorkspaceFrontend = () => {
        transport.removeListener("desktop:workspace-frontend-header-state", receiveHeader)
        header.dispose()
        split.dispose()
      }
    } else throw error("mount_workspace","Independent Workspace Frontend is required")
    if ("remoteUrl" in entry && typeof entry.remoteUrl === "string") {
      const url = entry.remoteUrl
      remoteLinkButton.addEventListener("click", () => {
        void (async () => {
          const response: Result<true> = await transport.invoke("desktop:copy-text", url)
          if (response.error !== null) throw response.error
          remoteLinkButton.textContent = "Đã sao chép"
          remoteLinkButton.title = "Liên kết iPhone đã sao chép. Nhấn để sao chép lại."
        })().catch(cause => extensionUi?.report(cause))
      })
      remoteLinkButton.hidden = false
    }
    extensionUi?.workspaceReady()
    return undefined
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

const desktopNative = {
  requestChat: (request: import("@hh/desktop-protocol/types").DesktopRequest) =>
    transport.invoke("desktop:chat-request", request),
  shellReady: () => shellReady,
  chatSurfaces: {
    onPromoted: (listener: (value: { surfaceId: string; conversationId: string }) => void) => {
      promotedSurfaceListeners.add(listener)
      return () => { promotedSurfaceListeners.delete(listener) }
    },
    open: async (descriptor: ChatSurfaceDescriptor) => {
      if (!workspaceContributions.ownsView("chat-workspace"))
        throw error("chat_surface_open", "No mounted Chat Workspace owns the conversation")
      const vendor = descriptor.kind === "sidebar" ? descriptor.vendorExtensionId : undefined
      if (vendor) {
        const slot = document.getElementById(descriptor.slotId)
        const page = slot?.closest<HTMLElement>(".hh-owner-page")
        if (!page || !page.isConnected)
          throw error("chat_surface_open", "Sidebar requires an existing Host-owned page")
        // The renderer-provided vendor ID is not proof of association. Confirm
        // the exact conversation with the authorized backend before enabling
        // cross-surface pill state/actions for this one Host page.
        const checked: Result = await transport.invoke("desktop:vendor-conversation", {
          method: "vendor_conversation", action: "authorize", extensionId: vendor,
          conversationId: descriptor.conversationId,
        })
        if (checked.error || !object(checked.value)
          || checked.value.id !== descriptor.conversationId
          || !object(checked.value.chat_vendor)
          || checked.value.chat_vendor.extension_id !== vendor)
          throw error("chat_surface_open", "Sidebar vendor association was not authorized")
        const existing = vendorSidebarSlots.get(descriptor.slotId)
        if (existing && existing.surfaceId !== descriptor.surfaceId)
          throw error("chat_surface_open", "Sidebar slot already owns another conversation surface")
        vendorSidebarSlots.set(descriptor.slotId, {
          surfaceId: descriptor.surfaceId, conversationId: descriptor.conversationId,
          extensionId: vendor,
        })
      }
      try { await chatSurfaceWebviews.open(descriptor) }
      catch (cause) {
        if (vendor && vendorSidebarSlots.get(descriptor.slotId)?.surfaceId === descriptor.surfaceId)
          vendorSidebarSlots.delete(descriptor.slotId)
        throw cause
      }
    },
    close: async (surfaceId: string) => {
      try { await chatSurfaceWebviews.close(surfaceId) }
      finally {
        for (const [slot, owner] of vendorSidebarSlots)
          if (owner.surfaceId === surfaceId) vendorSidebarSlots.delete(slot)
      }
    },
  },
  setLanguage: (locale: HostLanguage) => languageOwner.set(locale),
  setLayoutState,
  setWorkspaceFrame: (state: WorkspaceFrameState) => {
    if (!workspaceContributions.ownsView("chat-workspace"))
      throw error("workspace_frame", "No mounted Chat Workspace owns the frame")
    if (!workspaceFrame) throw error("workspace_frame", "Host workspace frame is missing")
    workspaceFrame.setState(state)
  },
  mountOverviewAction: (slotId: string) => {
    if (!overviewUi) throw error("overview_anchor", "Host Overview is not mounted")
    return overviewUi.attach(slotId)
  },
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
  vendorConversations: {
    register(port: import("@hh/desktop-protocol/types").VendorConversationWorkspacePort) {
      if (!workspaceContributions.ownsView("chat-workspace")) throw error("vendor_conversation", "Workspace is not mounted")
      return vendorConversations.register(port)
    },
    open: async (conversation: import("@hh/desktop-protocol/types").Conversation,expectedHandle?:string) => {
      const id = conversation.chat_vendor?.extension_id
      if (id && extensionUi) {
        const mounted=extensionUi.activeVendorHandle(id)
        if(expectedHandle!==undefined&&mounted!==expectedHandle)return
        if (!await selectActiveConversation(conversation.id)) return
        const intent = activeRepositories.selectionRevision()
        if(mounted&&extensionUi.activeVendorHandle(id)===mounted){
          await extensionUi.selectVendor(id,conversation.id,mounted)
          return
        }
        if(expectedHandle!==undefined)return
        const result: Result = await transport.invoke("desktop:extensions-list")
        if (intent !== activeRepositories.selectionRevision()) return
        if (result.error) throw result.error
        const entries = result.value as { id: string }[]
        if (entries.some(entry => entry.id === id)) {
          if (disposeIndependentVendorSurfaces) setLayoutState({ panel: "ready", rail: true })
          await extensionUi.openInstalled(id,conversation.id)
          if(intent===activeRepositories.selectionRevision()&&activeRepositories.current()?.conversationId===conversation.id)
            await extensionUi.selectVendor(id,conversation.id)
        }
        if (activeRepositories.current()?.conversationId !== conversation.id) return
      }
      if(!id) await vendorConversations.open(conversation)
    },
    async createFrom(conversation: import("@hh/desktop-protocol/types").Conversation) {
      const extensionId = conversation.chat_vendor?.extension_id
      if (!extensionId) throw error("vendor_conversation", "Source has no vendor association")
      const checked: Result = await transport.invoke("desktop:vendor-conversation", {
        method: "vendor_conversation", action: "authorize", extensionId, conversationId: conversation.id })
      if (checked.error) throw checked.error
      const source = checked.value as import("@hh/desktop-protocol/types").Conversation
      const created: Result = await transport.invoke("desktop:vendor-conversation", {
        method: "vendor_conversation", action: "create", extensionId, repositoryPath: source.repositoryPath })
      if (created.error) throw created.error
      const { conversationId } = created.value as { conversationId: string }
      const authorized: Result = await transport.invoke("desktop:vendor-conversation", {
        method: "vendor_conversation", action: "authorize", extensionId, conversationId })
      if (authorized.error) throw authorized.error
      const createdConversation = authorized.value as Conversation
      await desktopNative.vendorConversations.open(createdConversation)
    },
    subscribe: (listener: () => void) => vendorConversations.subscribe(listener),
    refresh: (conversations: Conversation[]) => acceptConversationCatalog(conversations),
    async mountIcon(id: string, slotId: string) {
      const result: Result = await transport.invoke("desktop:extensions-list")
      if (result.error) throw result.error
      const entry = (result.value as { id: string; icon: string; iconUrl?: string }[]).find(item => item.id === id)
      const slot = document.getElementById(slotId)
      if (slot) slot.replaceChildren(extensionIcon("extension", entry?.icon))
    },
  },
  pages: {
    register(ownerId: string, receive: (command: import("@hh/desktop-protocol/types").HostPageCommand) => void) {
      if (![workspaceContributions, contributions].some(owner => owner.ownsView(ownerId)) || !extensionUi)
        throw error("register_pages", "Page provider does not own a mounted contribution")
      return extensionUi.registerPages(ownerId, receive)
    },
    open(ownerId: string, page: import("@hh/desktop-protocol/types").HostPage) {
      if (!extensionUi) throw error("open_page", "Host tab owner is unavailable")
      extensionUi.openPage(ownerId, page)
    },
    close(ownerId: string, pageId: string) { extensionUi?.closePage(ownerId, pageId) },
    update(ownerId: string, page: import("@hh/desktop-protocol/types").HostPage) {
      if (!extensionUi) throw error("update_page", "Host tab owner is unavailable")
      extensionUi.updatePage(ownerId, page)
    },
  },
  extensionConversation: (conversationId: string) => selectActiveConversation(conversationId),
  conversationCatalog: (conversations: Conversation[], paths?: string[]) => acceptConversationCatalog(conversations, paths),
  rememberRepository: (repositoryPath: string) => activeRepositories.rememberRepository(repositoryPath),
  selectDraftRepository: (repositoryPath: string) => {
    const accepted = activeRepositories.selectDraft(repositoryPath)
    syncExtensionSelection()
    return accepted
  },
  clearRepositorySelection: () => { activeRepositories.clear(); syncExtensionSelection() },
  activeRepository: (value: ActiveRepository) => value.conversationId ? selectActiveConversation(value.conversationId) : Promise.resolve(false),
  chooseRepository: (): Promise<string | null> => transport.invoke("desktop:choose-repository"),
  openRepository: (path: string): Promise<Result<true>> => transport.invoke("desktop:open-repository", path),
  copyText: (value: string): Promise<Result<true>> =>
    value.length <= INLINE_CLIPBOARD_CHARS
      ? transport.invoke("desktop:copy-text", value)
      : copyTextWithChunks(value, request =>
        transport.invoke("desktop:copy-text-chunks", request)),
}
transport.on("desktop:vendor-intent-selection",(_event,value:unknown)=>{
  if(!object(value)||typeof value.handle!=="string"||!object(value.conversation)||typeof value.conversation.id!=="string"||
    !object(value.conversation.chat_vendor)||typeof value.conversation.chat_vendor.extension_id!=="string"||
    extensionUi?.activeVendorHandle(value.conversation.chat_vendor.extension_id)!==value.handle)return
  void desktopNative.vendorConversations.open(value.conversation as Conversation,value.handle).catch(cause=>extensionUi?.report(cause))
})
const hostViewRegistry = {
  async openExternalUrl(extensionId: string, url: string): Promise<void> {
    // Reusable HTTPS opener for registered views; no extension-name branches.
    if (!contributions.ownsView(extensionId))
      throw error("open_external", "Extension does not own a mounted view")
    const response: Result<true> = await transport.invoke("desktop:open-external", url)
    if (response.error) throw response.error
    if (response.value !== true) throw error("open_external", "External browser launch not acknowledged")
  },
  register: (view: EmbeddedViewContribution) => {
    const owner = [workspaceContributions, contributions].find(candidate => candidate.accepts(view.extensionId))
    if (!owner) throw error("register_view", "Unexpected embedded contribution", [{ plugin_id: view.extensionId }])
    owner.register(view)
  },
  registerBuffer(extensionId: string, listener: (value: ActiveRepository | null) => void) {
    // Mount registration can synchronously subscribe before the disposer has
    // been committed. Authority comes from the same validated view owner.
    if (!contributions.ownsView(extensionId))
      throw error("register_buffer", "Extension does not own a mounted view")
    return activeRepositories.register(extensionId, listener)
  },
  /** Late async page runtimes announce when their keyed command listener is
   * attached. Re-activate the selected Host key; no polling or guessed tab ID. */
  activateTabs(extensionId: string) {
    if (!contributions.ownsView(extensionId))
      throw error("activate_tabs", "Extension does not own a mounted view")
    extensionUi?.activateCurrentTab(extensionId)
  },
}
return { desktopNative, hostViewRegistry }
}
