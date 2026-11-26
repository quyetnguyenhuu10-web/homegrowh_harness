import { installNativeChatUI } from "./native_chat_ui.js"
import type { ChatUISnapshot, ChatUIEvent } from "@hh/desktop-protocol/types"
import { createChatSendOwner } from "@hh/chat-client/send"
import { lazy, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createRoot } from "react-dom/client"
import { NativeChatPanel, installNativeOverviewReserve, useNativeChatSurface } from "./native_surface.js"
import { installNativeOverviewMirror } from "./native_overview_mirror.js"
import { mountWorkspaceOverviewPanel } from "./workspace_overview.js"
import { useWorkspaceHeaderProjection } from "./workspace_header_projection.js"
import { NativePrimaryChatShell } from "./native_primary_header.js"
import { createPrimaryProjection } from "./primary_projection.js"
import { hasCommittedIsolatedSurface } from "./surface_ready.js"
import { useWorkspaceNavigationControl } from "./workspace_navigation_control.js"
import { useNavigationProjectionOwner } from "./workspace_navigation_channel.js"
import { WorkspaceNavigationView } from "./workspace_navigation_view.js"
import { Icon } from "@hh/chat-ui-react"
import type { WorkspacePageState } from "./runtime.pages.contract.js"
import type { HostPageCommand, VendorConversationSurface } from "@hh/desktop-protocol/types"
import { createUploadedFontLibrary } from "@hh/chat-ui-react/uploaded-fonts"
import { createDesktopTransport, type ChatWorkspaceTransport } from "./transport.js"
import { LazyChatContainer as ChatContainer } from "@hh/chat-ui-react/lazy"
// This Public application chooses the separate, lazy-loaded presentation
// bundle. A stable module-level function retains React.lazy identity and
// preserves Suspense across ordinary Chat Workspace re-renders.
const loadChatContainer = async () => {
  const [container, composer] = await Promise.all([
    import("@hh/chat-ui-react/container"),
    import("@hh/chat-ui-react/composer"),
  ])
  // The caller is the actual composition root. Keep both independently
  // published bundles lazy, but select one stable Composer for each Container.
  return { ChatContainer: (options: Omit<ChatContainerOptions, "composerComponent">) =>
    <container.ChatContainer {...options} composerComponent={composer.ChatComposer}/> }
}
import type { ChatContainerOptions } from "@hh/chat-ui-react/types"
import { ChatContainerSkeleton, DesktopSkeleton } from "@hh/chat-ui-react/skeleton"
import { LoadingRegion } from "@hh/chat-ui-react/loading"
import * as composerSelection from "@hh/composer-selection-core/selection"
import * as composerSearch from "@hh/composer-selection-core/search"
import { createErrorBanner, ErrorBanner } from "@hh/chat-ui-react/error-banner"
import { deliverHostErrorOnce, applyActivitySnapshot, pageRpcChange } from "@hh/chat-client/receipts"
import { menuItems } from "@hh/chat-ui-react/menu-data"
import { filesystemPermissionOptions, hostLoopbackPermissionOptions } from "@hh/chat-ui-react/permissions"
import { resolveVscodeIconsTreeIcon } from "@hh/file-explorer-icons"
import type { ConversationNavigationItem, ConversationNavigationRequest } from "@hh/chat-ui-react/navigation"
import { error, object, isRenderItem, isRequest, type ActiveModelSelection, type Bootstrap, type ChatInput, type Conversation, type DesktopNavigationLocation,
  type DesktopBridge, type DesktopRequest, type DesktopResync, type HostEvent, type ChatRenderBufferChange,
  type FilesystemMode, type WorkspaceAccessApproval, type ExtensionDeployApproval, type TerminalUnsandboxedApproval, type PersistenceIssue,
  type QueuedUserMessage } from "@hh/desktop-protocol"
import { assembleDesktopUiState } from "./state.js"
import { createChatClientState } from "@hh/chat-client/state"
import type { ClientRenderBuffer, ClientRow, ClientError } from "@hh/chat-client/types"
import { createConversationNavigationState } from "@hh/chat-ui-react/navigation/state"
import type { ChatRenderItem } from "@hh/chat-ui-react/types"
import { createChatRenderBuffer, createChatContextUsageBuffer } from "@hh/chat-presentation-core/buffers"
import { createConversationActivityState } from "@hh/chat-presentation-core/activity"
import { composerAvailability, createResyncController, createHistoryReadiness } from "@hh/chat-client"
import { createUiSendOwner, type RecoverableSend } from "./send_owner.js"
import { ConversationLoading } from "./conversation_loading.js"
import { applyUiPreferencesSnapshot } from "@hh/chat-ui-react/preferences"
import { setWebKeywordColor, useTextAppearance } from "@hh/chat-ui-react/appearance"
import { useLocale } from "@hh/chat-ui-react/locale"

/** The mounted Desktop runtime composes its own state ports. The standalone
 * state Public API remains available to SDK/tests and both share the sole
 * viewport-state policy in state.ts; neither Public implementation imports
 * the other's stateful composition or renderer lifecycle. */
function createDesktopUiState(protocol: {
  error(operation: string, message: string, data?: unknown[]): ClientError
  isRenderItem(value: unknown): value is ClientRow
}) {
  return assembleDesktopUiState({
    createClientState: createChatClientState,
    createRenderBuffer: () => {
      const buffer = createChatRenderBuffer<ChatRenderItem>([])
      return buffer as typeof buffer & ClientRenderBuffer
    },
    navigation: createConversationNavigationState(),
    activity: createConversationActivityState(),
    contextUsage: createChatContextUsageBuffer({ used: null, limit: 0 }),
    isRow: protocol.isRenderItem,
    error: protocol.error,
  })
}

/** Sole vendor icon owner lives with the navigation that mounts it. Icon
 * bytes remain Host catalog-owned and are never persisted per conversation. */
function VendorIcon({ extensionId }: { extensionId: string }) {
  const id = useId()
  useEffect(() => {
    const port = window.desktopNative?.vendorConversations
    if (!port?.mountIcon || !port.subscribe) return
    let live = true
    const refresh = () => {
      void port.mountIcon!(extensionId, id).catch(cause => {
        // Missing assets never hide history; keep the original failure visible.
        const slot = live ? document.getElementById(id) : null
        if (slot) { slot.textContent = "◇"; slot.title = JSON.stringify(cause) }
      })
    }
    refresh()
    const stop = port.subscribe!(refresh)
    return () => { live = false; stop() }
  }, [extensionId, id])
  return <span id={id} className="hh-vendor-navigation-icon" aria-label={extensionId}>
    {!window.desktopNative?.vendorConversations?.mountIcon ? "◇" : null}</span>
}

const filesystemLocaleKeys = {
  workspace_rw_deny: ["permissions.folderOnly", "permissions.folderOnlyDescription"],
  workspace_rw_ask: ["permissions.askOutside", "permissions.askOutsideDescription"],
  workspace_rw_auto: ["permissions.autoOutside", "permissions.autoOutsideDescription"],
  workspace_ro_ask: ["permissions.readOnly", "permissions.readOnlyDescription"],
} as const
import type { McpServer, ConfirmedUserMessage } from "@hh/desktop-protocol/types"
// oxlint-disable-next-line import/no-unassigned-import -- application viewport stylesheet
import "./styles.css"
// oxlint-disable-next-line import/no-unassigned-import -- Overview presentation stylesheet
import "./overview_panel.css"

// The renderer Public owner assembles its own composer capability from the
// independent selection and search libraries.
const selectionCore = {
  ...composerSelection,
  ...composerSearch,
  validateComposerItems: (items: Parameters<typeof composerSelection.validateComposerItems>[0]): void =>
    composerSelection.validateComposerItems(items, { allowEmptyModels: true }),
}
type UiWorkspacePageState = WorkspacePageState<ReturnType<typeof createChatSendOwner>, RecoverableSend>

type ChatSurfaceContext = { surfaceId: string; slotId: string; conversationId: string;
  kind: "primary" | "sidebar" | "vendor";
  draftRepositoryPath?: string;
  vendorExtensionId?: string }
type VendorExtensionId = string
const vendorExtensionId = (value: string | undefined): string | undefined => value
declare global { interface Window {
  desktop: DesktopBridge
  hhChatSurface?: {
    context(): Promise<ChatSurfaceContext>
    promote?(conversationId: string): Promise<void>
    navigate?(intent: { type: "new_conversation"; repositoryPath: string }): Promise<void>
    ready?(): Promise<void>
    onBeforeClose?(handler: () => Promise<void>): () => void
    onOverviewReserve?(listener: (pixels: number) => void): () => void
    onOverviewPresentation?(listener: (value: { visible: boolean; html: string }) => void): () => void
    overviewAction?(action: string): Promise<void>
    onUI(listener: (values: ChatUISnapshot[]) => void): () => void
    uiAction(event: ChatUIEvent): Promise<void>
  }
} }
const ConversationSplitLayout = lazy(() => import("@hh/chat-ui-react/navigation/layout")
  .then(module => ({ default: module.ConversationSplitLayout })))
function NavigationReady({ children, onReady }: { children: ReactNode; onReady: () => void }) {
  useEffect(onReady, [onReady])
  return children
}

function ChatOnlyLayout({ children, navigationVisibility, onNavigationVisibilityCommitted }: {
  children: ReactNode
  navigationVisibility?: boolean; onNavigationVisibilityCommitted?: (visible: boolean) => void
}) {
  const visible = navigationVisibility ?? true
  useLayoutEffect(() => {
    if (navigationVisibility !== undefined) onNavigationVisibilityCommitted?.(visible)
  }, [navigationVisibility, visible, onNavigationVisibilityCommitted])
  return <div className="hh-ui hh-chat-layout hh-workspace-chat-only" data-navigation-open={visible}
    data-application-view="home">
    <div className="hh-chat-pane">{children}</div>
  </div>
}
function isBootstrap(value: unknown): value is Bootstrap {
  return object(value) && Array.isArray(value.conversations) && Array.isArray(value.models)
    && Array.isArray(value.accessOptions) && typeof value.selectedId === "string"
    && typeof value.activeModelId === "string" && Array.isArray(value.activeSends)
}
function isActiveModel(value: unknown): value is ActiveModelSelection {
  return object(value) && typeof value.model_id === "string"
    && (value.reasoning_effort === undefined || typeof value.reasoning_effort === "string")
}
function isResync(value: unknown): value is DesktopResync {
  return object(value) && typeof value.conversationId === "string" && typeof value.viewId === "string"
    && typeof value.atTail === "boolean" && Array.isArray(value.rows)
    && ((value.hasOlder === undefined && value.hasNewer === undefined)
      || (typeof value.hasOlder === "boolean" && typeof value.hasNewer === "boolean"))
    && Array.isArray(value.activities) && typeof value.status === "string"
    && Array.isArray(value.conversations)
}
function isDraftQueue(value: unknown, owner: string): value is QueuedUserMessage[] {
  return Array.isArray(value) && value.every(item => object(item) && item.type === "intervention"
    && typeof item.id === "string" && !!item.id && item.conversationId === owner
    && typeof item.text === "string" && (item.status === "queued" || item.status === "submitting")
    && item.items === undefined && item.images === undefined)
}
async function copyText(text: string) {
  const result: unknown = await window.desktop.copyText(text)
  if (!object(result)) throw error("clipboard", "Clipboard returned an invalid result")
  if (result.error) throw result.error
  if (result.value !== true) throw error("clipboard", "Clipboard did not confirm copy")
}
/** Chat Workspace presentation policy; neither Host nor the headless SDK owns it. */
function placementConflict(conversation: { id: string; title: string }, occupied: "primary" | "sidebar", locale: "vi" | "en") {
  const message = locale === "en" ? occupied === "primary"
    ? `Conversation “${conversation.title}” is already open in the main chat. Select another main conversation before opening it in the sidebar.`
    : `Conversation “${conversation.title}” is open in a sidebar tab. Close that tab before opening it in the main chat.`
    : occupied === "primary"
      ? `Hội thoại “${conversation.title}” đang mở ở chat chính. Hãy chuyển chat chính sang hội thoại khác trước khi mở trong thanh bên.`
      : `Hội thoại “${conversation.title}” đang mở trong thanh bên. Hãy đóng tab hội thoại đó trước khi mở ở chat chính.`
  return { source: "chat_workspace", operation: "open_conversation", type: "state_error", message,
    data: [{ conversationId: conversation.id, occupiedSurface: occupied }], causes: [] }
}
type HostWorkspaceSlots = {
  rail: string; navigation: string; chat: string; application: string
  applicationNavigation: string; applicationMain: string; applicationOverlay: string
}
function App({ topbarSlotId, panelSlots, onInitialFrame, shared, desktop, secondaryConversationId, activation,
  inline = false, onNativeReady, onNativeRelease, independent = false, workspaceControl, splitCapability }: {
  topbarSlotId: string; onInitialFrame(): void; shared: UiWorkspacePageState; desktop: ChatWorkspaceTransport
  panelSlots?: HostWorkspaceSlots
  secondaryConversationId?: string; activation?: HostPageCommand | VendorConversationSurface | ChatSurfaceContext
  inline?: boolean; onNativeReady?: () => void
  onNativeRelease?: (release: () => Promise<void>) => void
  independent?: boolean
  workspaceControl?: ReturnType<typeof useWorkspaceNavigationControl>
  splitCapability?: string
}) {
  const secondary = secondaryConversationId !== undefined
  const externalHeader = independent && !!workspaceControl
  const mountOverview = secondary || externalHeader ? undefined : window.desktopNative?.mountOverviewAction
  // A real guest has its own App + render buffer. Host retains all navigation,
  // activity, approval and send ownership, but must not duplicate transcript
  // reconciliation while the guest is in charge.
  const [primaryProjection] = useState(() => createPrimaryProjection(!secondary && !independent))
  const { sendOwner, recoveredSends, setRecoveredSends } = shared
  const submissions = useRef(new Set<Promise<unknown>>())
  const closingSurface = useRef(false)
  const { locale, t } = useLocale()
  useEffect(() => { if (!secondary) window.desktopNative?.setLanguage?.(locale) }, [locale])
  const [ui] = useState(() => createDesktopUiState({ error, isRenderItem }))
  const [historyReadiness] = useState(createHistoryReadiness)
  // This renderer only consumes durable appearance preferences. A late
  // bootstrap/focus read must not roll back a newer backend event.
  const appearanceVersion = useRef(0)
  const resyncCurrent = useRef<() => void>(() => {})
  const beginHistoryPage = useRef<(view: { owner: string; viewId: string }) => () => void>(() => () => {})
  const [banner] = useState(createErrorBanner)
  const [fontLibrary] = useState(() => createUploadedFontLibrary(desktop, undefined, normalize_error, error, "chat_workspace"))
  const textAppearance = useTextAppearance()
  const seenErrorNotices = useRef(new Set<string>())
  useSyncExternalStore(ui.activity.subscribe, ui.activity.revision, ui.activity.revision)
  const usage = ui.contextUsage
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const catalogRef = useRef<Conversation[]>([])
  const catalogRevision = useRef(0)
  const [repositoryPaths, setRepositoryPaths] = useState<string[]>([])
  type NewChat = { intentId: string; repositoryPath: string; buffer: ReturnType<typeof createChatRenderBuffer<ChatRenderItem>>; pending: boolean;
    images: Map<string, { file: File; url: string }>; permissions: Record<string, string | boolean> }
  const newChatRef = useRef<NewChat | null>(null)
  const [newChat, setNewChat] = useState<NewChat | null>(null)
  const [primaryDraft, setPrimaryDraft] = useState<{ intentId: string; repositoryPath: string } | null>(null)
  const primaryDraftRef = useRef<typeof primaryDraft>(null)
  const [promotedViewId, setPromotedViewId] = useState<string | null>(null)
  const [newChatRecovery, setNewChatRecovery] = useState<{ revision: number; input: RecoverableSend }>()
  const [view, setView] = useState<ReturnType<typeof ui.open> | null>(null)
  // Only a backend receipt after SQLite's last write/seal may unlock a
  // Session's clipboard and feedback actions. Native session_finished is NOT
  // a database commit signal. Retain receipts across out-of-order SSE paints
  // and restore rows through the ordinary history/resync projection.
  const sealedSends = useRef(new Map<string, { conversationId: string; sendId: string;
    rating?: "like" | "dislike" | null }>())
  const applySealedSends = (conversationId: string) => {
    const current = ui.current()
    if (!current || current.owner !== conversationId) return
    for (const receipt of sealedSends.current.values()) {
      if (receipt.conversationId !== conversationId) continue
      const row = current.buffer.snapshot().find(item =>
        item.type === "session_duration" && item.sendId === receipt.sendId)
      if (!row || row.type !== "session_duration" || !row.id) continue
      if (row.finalized === true && (receipt.rating === undefined || row.rating === receipt.rating)) continue
      current.buffer.update(row.id, { ...row, finalized: true,
        ...(receipt.rating === undefined ? {} : { rating: receipt.rating }) })
    }
  }
  const [openedModel, setOpenedModel] = useState<{ viewId: string; selection: ActiveModelSelection } | null>(null)
  const [openedAccess, setOpenedAccess] = useState<{ viewId: string; id: string } | null>(null)
  const [openedFilesystem, setOpenedFilesystem] = useState<{ viewId: string; mode: FilesystemMode } | null>(null)
  const [openedHostLoopback, setOpenedHostLoopback] = useState<{ viewId: string; enabled: boolean } | null>(null)
  const [openedReadOnlyFolders, setOpenedReadOnlyFolders] = useState<{ viewId: string; paths: string[] } | null>(null)
  const [readonlyDirectoryChange, setReadonlyDirectoryChange] = useState<{
    viewId: string; directories: (string | null)[]; revision: number
  } | null>(null)
  const readonlyRevision = useRef(0)
  const [pendingWorkspaceAccess, setPendingWorkspaceAccess] = useState<WorkspaceAccessApproval[]>([])
  const [pendingExtensionDeploy, setPendingExtensionDeploy] = useState<ExtensionDeployApproval[]>([])
  const [pendingTerminalUnsandboxed, setPendingTerminalUnsandboxed] = useState<TerminalUnsandboxedApproval[]>([])
  const [draftQueues, setDraftQueues] = useState<Record<string, QueuedUserMessage[]>>({})
  // UI input is locked by Undo intent; only backend's final trustworthy
  // completion event releases it, never the HTTP request acknowledgement.
  const [undoLocked, setUndoLocked] = useState<Record<string, string>>({})
  const [confirmedDrafts, setConfirmedDrafts] = useState<Record<string, ConfirmedUserMessage[]>>({})
  const confirmedTimers = useRef(new Map<string, number>())
  const draftRevisions = useRef(new Map<string, number>())
  const [persistenceWarning, setPersistenceWarning] = useState<PersistenceIssue | null>(null)
  const persistenceEventsSeen = useRef(new Set<string>())
  const [decidingWorkspaceAccess, setDecidingWorkspaceAccess] = useState<Set<string>>(() => new Set())
  const [decidingExtensionDeploy, setDecidingExtensionDeploy] = useState<Set<string>>(() => new Set())
  const [decidingTerminalUnsandboxed, setDecidingTerminalUnsandboxed] = useState<Set<string>>(() => new Set())
  const accessWrites = useRef(new Map<string, Promise<void>>())
  // Unsent model/permission choices are shared with Host RAM for agent Sends;
  // normal Composer persistence semantics remain unchanged.
  const composerSnapshotWrites = useRef(new Map<string, Promise<void>>())
  const [loading, setLoading] = useState<{ viewId: string; historyReady: boolean; failure?: string } | null>(null)
  const [navigationReady, setNavigationReady] = useState(false)
  const [readyView, setReadyView] = useState<string | null>(null)
  const [startupError, setStartupError] = useState("")
  const [maxRequestRetries, setMaxRequestRetries] = useState(0)
  const [rightPanel, setRightPanel] = useState<{ loading: boolean } | null>(null)
  const [extensionRailOpen, setExtensionRailOpen] = useState(false)
  const [mcpServers, setMcpServers] = useState<McpServer[] | undefined>()
  const modelRevision = useRef(0)
  const mcpRevision = useRef(-1)
  const acceptMcp = (value: unknown) => {
    if (!object(value) || typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 0
      || !Array.isArray(value.servers) || !value.servers.every(server => object(server)
        && typeof server.id === "string" && typeof server.name === "string" && typeof server.connected === "boolean"))
      throw error("mcp_catalog", "Desktop returned an invalid MCP catalog")
    if (value.revision < mcpRevision.current) return
    mcpRevision.current = value.revision
    setMcpServers(value.servers)
  }
  const sequence = useRef(0)
  const onNavigationReady = useCallback(() => setNavigationReady(true), [])
  const onChatReady = useCallback(() => {
    if (view) setReadyView(view.viewId)
    if (view && secondary) onNativeReady?.()
  }, [view?.viewId, secondary, onNativeReady])
  // A newly keyed ChatContainer must never interpret an uninitialized loading
  // receipt as an already restored (empty) history window.
  const waitingForView = !!view && (loading?.viewId !== view.viewId || !loading.historyReady)
  const historyFailure = loading?.viewId === view?.viewId ? loading?.failure : undefined
  const openedHistoryView = useRef<string | null>(null)
  const failHistory = (viewId: string, cause: unknown) => {
    if (ui.current()?.viewId !== viewId) return
    const failure = object(cause) && typeof cause.message === "string" ? cause.message : "Không thể tải hội thoại"
    setLoading(current => current?.viewId === viewId ? { ...current, failure } : current)
  }
  useEffect(() => { if (!secondary) { document.documentElement.dataset.desktopShellReady = "true"; onInitialFrame() } }, [])
  const call = async (request: DesktopRequest) => {
    const result = await desktop.request(request)
    // The caller reports once at its async boundary. Reporting here as well
    // duplicates the same backend failure in the banner.
    if (result.error) throw result.error
    return result.value
  }
  const releaseNativeView = useCallback(async () => {
    closingSurface.current = true
    await Promise.allSettled([...submissions.current])
    const released = ui.current()
    if (!released) return
    const result = await desktop.request({ method: "release_view",
      conversationId: released.owner, viewId: released.viewId })
    if (result.error) throw result.error
  }, [desktop, ui])
  useLayoutEffect(() => { onNativeRelease?.(releaseNativeView) }, [onNativeRelease, releaseNativeView])
  const acceptDrafts = (owner: string, incoming: unknown) => {
    if (!isDraftQueue(incoming, owner)) throw error("draft_queue", "Invalid backend draft queue snapshot")
    draftRevisions.current.set(owner, (draftRevisions.current.get(owner) ?? 0) + 1)
    setDraftQueues(current => ({ ...current, [owner]: incoming }))
  }
  const refreshDrafts = async (owner: string) => {
    const previous = draftRevisions.current.get(owner) ?? 0
    const drafts = await call({ method: "draft_queue_list", conversationId: owner })
    // Events received while the HTTP read was pending are newer than its snapshot.
    if ((draftRevisions.current.get(owner) ?? 0) === previous) acceptDrafts(owner, drafts)
  }
  const report = (cause: unknown) => {
    const original = normalize_error(cause, { source: "desktop", operation: "ui" })
    banner.show(original.message, JSON.stringify(original, null, 2), "error")
  }
  // Deliver accepted backend catalog snapshots synchronously, before selection
  // or any isolated viewport mounts. Secondary renderers cannot replace Host state.
  const acceptCatalog = (rows: Conversation[], paths?: string[]) => {
    ++catalogRevision.current
    catalogRef.current = rows
    setConversations(rows)
    if (paths) setRepositoryPaths(paths)
    if (!secondary) {
      try {
        const host = window.desktopNative
        if (host?.conversationCatalog) host.conversationCatalog(rows, paths)
        else host?.vendorConversations?.refresh?.(rows)
      } catch (cause) { report(cause) }
    }
  }
  const nativePrimary = useNativeChatSurface(!secondary && panelSlots && primaryDraft ? {
    surfaceId: `hh-chat-primary:${primaryDraft.intentId}`,
    slotId: `hh-native-primary-content-${primaryDraft.intentId}`,
    conversationId: "", draftRepositoryPath: primaryDraft.repositoryPath, kind: "primary",
  } : !secondary && panelSlots && view ? {
    surfaceId: `hh-chat-primary:${view.viewId}`,
    slotId: `hh-native-primary-content-${view.viewId}`,
    conversationId: view.owner, kind: "primary",
  } : null, () => { setReadyView(view?.viewId ?? primaryDraft?.intentId ?? null) }, report)
  // The Host has no transcript rendering branch; native load failures are
  // errors rather than permission to instantiate a second ChatContainer.
  // Child guests alone hold the 120-row render window.
  const startupReady = !!bootstrap && navigationReady && (newChat !== null
    ? readyView === newChat.intentId : !!view && readyView === view.viewId
      && openedModel?.viewId === view.viewId && (independent || nativePrimary))
  useEffect(() => {
    if (secondary) return
    document.documentElement.dataset.desktopStartupError = String(!!startupError)
    document.documentElement.dataset.desktopReady = String(startupReady && !startupError)
  }, [startupError, startupReady])
  const refreshNavigationActivities = async () => {
    const snapshot = await call({ method: "activity_snapshot" })
    // This is a Host-owned activity receipt, not a viewport history resync.
    // Never select/open another chat to reconcile its navigation spinner.
    let recoveredGuestTerminal = false
    applyActivitySnapshot<Extract<HostEvent, { type: "activity" }>["activity"]>(snapshot, receipt => {
      // An isolated WebContentsView owns only its mounted conversation. It
      // must recover a missed terminal receipt without changing other views.
      const guestOwner = ui.current()?.owner ?? secondaryConversationId
      if (secondary && guestOwner && receipt.conversationId !== guestOwner) return
      if (secondary && guestOwner && receipt.status !== "running"
        && ui.activity.isRunning(guestOwner)) recoveredGuestTerminal = true
      ui.receive({ type: "activity", activity: receipt })
      if (receipt.status !== "running")
        sendOwner.terminal(receipt.conversationId, receipt.sendId,
          receipt.status, receipt.retractUserMessage === true)
    }, { error, object })
    // An SSE gap can also drop send_persisted and its completed duration row.
    // Chat's resync restores the backend's durable seal and exact timeline row.
    if (recoveredGuestTerminal) resyncCurrent.current()
  }
  useEffect(() => {
    let disposed = false, timer: number | undefined
    const hasRunningSend = () => secondary
      ? !!ui.current() && ui.activity.isRunning(ui.current()!.owner)
      : conversations.some(conversation => ui.activity.isRunning(conversation.id))
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = undefined
      if (disposed || !hasRunningSend()) return
      // Native SSE events remain the immediate authority. This bounded check
      // runs only while this viewport has a running Session and repairs missed
      // terminal receipts, including in isolated WebContentsView guests.
      timer = window.setTimeout(() => {
        timer = undefined
        void refreshNavigationActivities().catch(report).finally(() => {
          if (!disposed) schedule()
        })
      }, 4000)
    }
    const unsubscribe = ui.activity.subscribe(schedule)
    schedule()
    return () => {
      disposed = true
      unsubscribe()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [ui, secondaryConversationId, conversations])
  useEffect(() => {
    // WebContentsView has a separate document.fonts; its ChatContainer must
    // restore uploaded faces independently of the Host renderer. Legacy
    // secondary portals still share the Host document and its font library.
    if (secondary && !window.hhChatSurface) return
    let live = true
    // Font loading cannot block chat/history startup. Failures remain visible
    // through the ordinary error banner; there is no remote-font fallback.
    void fontLibrary.restore().catch(cause => { if (live) report(cause) })
    return () => { live = false; fontLibrary.dispose() }
  }, [fontLibrary, secondary])
  const refreshMcp = () => {
    // Snapshot and live events share the same revision guard. Opening the MCP
    // page is not required for restored connections to appear in the + menu.
    void call({ method: "mcp_list" }).then(acceptMcp).catch(report)
  }
  const connectedMcpServers = useMemo(() => mcpServers?.filter(server => server.connected)
    .map(server => ({ serverId: server.id, name: server.name })), [mcpServers])
  const showHostError = (cause: unknown, noticeId?: string) => {
    deliverHostErrorOnce(cause, noticeId, seenErrorNotices.current, report)
  }
  useEffect(() => {
    if (secondary) return
    const toggle = (event: Event) => {
      const open = (event as CustomEvent<{ open?: unknown }>).detail?.open
      if (typeof open !== "boolean") return
      if (open) window.dispatchEvent(new Event("hh:extension-expand"))
      else {
        // React owns panel state; the Host owns its permanent button.
        window.desktopNative?.setLayoutState?.({ panel: "closed", rail: false })
        setRightPanel(null)
        window.dispatchEvent(new Event("hh:extension-collapse"))
        window.dispatchEvent(new Event("hh:extension-close-panel"))
      }
      setExtensionRailOpen(open)
    }
    window.addEventListener("hh:host-right-panel-toggle", toggle)
    return () => window.removeEventListener("hh:host-right-panel-toggle", toggle)
  }, [])
  useEffect(() => {
    if (secondary) return
    // Clicking a plugin in the fourth column opens its view in the third column.
    const showPanel = () => setRightPanel(current => current ?? { loading: false })
    const hidePanel = () => setRightPanel(null)
    const viewChanged = (event: Event) => {
      const active = (event as CustomEvent<{ active: boolean }>).detail?.active === true
      if (!active) setRightPanel(null)
    }
    window.addEventListener("hh:extension-open-panel", showPanel)
    window.addEventListener("hh:extension-close-panel", hidePanel)
    window.addEventListener("hh:extension-view-changed", viewChanged)
    return () => {
      window.removeEventListener("hh:extension-open-panel", showPanel)
      window.removeEventListener("hh:extension-close-panel", hidePanel)
      window.removeEventListener("hh:extension-view-changed", viewChanged)
    }
  }, [])
  useEffect(() => { if (secondary) resyncCurrent.current() }, [activation])
  const showNewChat = (repositoryPath: string) => {
    ui.closeView()
    const next: NewChat = { intentId: crypto.randomUUID(), repositoryPath,
      buffer: ui.draftBuffer(), pending: false, images: new Map(), permissions: {} }
    setPromotedViewId(null)
    if (!secondary && panelSlots) {
      const grant = { intentId: next.intentId, repositoryPath }
      primaryDraftRef.current = grant
      setPrimaryDraft(grant)
    }
    newChatRef.current = next
    setNewChat(next)
    setNewChatRecovery(undefined)
    ui.navigation.open(null, repositoryPath)
    if (!secondary) window.desktopNative?.selectDraftRepository?.(repositoryPath)
    setView(null); setLoading(null); setOpenedModel(null); setOpenedAccess(null)
    setOpenedFilesystem(null); setOpenedHostLoopback(null); setOpenedReadOnlyFolders(null)
    historyReadiness.reset()
  }
  const rememberNewChat = async (path: string) => {
    const remembered = await call({ method: "remember_repository", repositoryPath: path, selectNewChat: true })
    if (!object(remembered) || typeof remembered.repositoryPath !== "string")
      throw error("remember_repository", "Repository membership was not acknowledged")
    if (Array.isArray(remembered.repositoryPaths)) setRepositoryPaths(remembered.repositoryPaths as string[])
    if (!secondary) window.desktopNative?.rememberRepository?.(remembered.repositoryPath)
    showNewChat(remembered.repositoryPath)
  }
  const open = async (conversation: Conversation, recordHistory = true,
    promotion?: { draft: NewChat; input: ChatInput }, keepPrimaryDraft = false) => {
    if (!secondary && conversation.chat_vendor && window.desktopNative?.vendorConversations) {
      await window.desktopNative.vendorConversations.open(conversation)
      if (recordHistory) window.desktopNative?.navigationVisit?.({ view: "home", conversationId: conversation.id })
      return
    }
    if (!secondary) {
      try { shared.claimPrimary(conversation) }
      catch (cause) {
        // The SDK optimistically selects before delivering the navigation intent.
        // Reject before touching the viewport and restore its actual selection.
        const current = ui.current()
        ui.navigation.open(current?.owner ?? null,
          conversations.find(item => item.id === current?.owner)?.repositoryPath ?? null)
        throw cause
      }
    }
    setStartupError("")
    if (!keepPrimaryDraft) {
      primaryDraftRef.current = null
      setPrimaryDraft(null)
    }
    newChatRef.current = null
    setNewChat(null)
    setOpenedModel(null)
    setOpenedAccess(null)
    setOpenedFilesystem(null)
    setOpenedHostLoopback(null)
    setOpenedReadOnlyFolders(null)
    setReadonlyDirectoryChange(null)
    const next = promotion
      ? ui.promoteDraft(conversation.id, promotion.draft.intentId, promotion.input)
      : ui.open(conversation.id, `${++sequence.current}:${crypto.randomUUID()}`)
    setPromotedViewId(promotion ? next.viewId : null)
    if (keepPrimaryDraft) setReadyView(next.viewId)
    openedHistoryView.current = null
    historyReadiness.begin(next.viewId)
    setPersistenceWarning(ui.persistenceIssue(conversation.id))
    ui.navigation.open(conversation.id, conversation.repositoryPath)
    setView(next)
    setLoading({ viewId: next.viewId, historyReady: false })
    // Publish the selection independently of transcript/history/model loading.
    // Host resolves the repository from the Workspace backend before notifying extensions.
    if (!secondary) void Promise.resolve(window.desktopNative?.extensionConversation?.(conversation.id)).catch(report)
    try {
      const restored = await call({ method: "open", conversationId: conversation.id, viewId: next.viewId, ...(secondary ? { secondary: true } : {}) })
      if (!isActiveModel(restored)) throw error("open", "Desktop did not restore the conversation model")
      if (ui.current()?.viewId !== next.viewId) return
      openedHistoryView.current = next.viewId
      // HTTP confirms model restoration, not that SSE delivered history.
      // Recover a missed first SSE frame through the existing resync.
      if (historyReadiness.waitingFor(next.viewId)) resyncCurrent.current()
      if (ui.current()?.viewId === next.viewId) setOpenedModel({ viewId: next.viewId, selection: restored })
      await accessWrites.current.get(conversation.id)
      const access = await call({ method: "get_access", conversationId: conversation.id })
      if (typeof access !== "string") throw error("open", "Desktop did not restore repository permission")
      if (ui.current()?.viewId === next.viewId) setOpenedAccess({ viewId: next.viewId, id: access })
      const filesystem = await call({ method: "get_filesystem_mode", conversationId: conversation.id })
      if (filesystem !== "workspace_rw_deny" && filesystem !== "workspace_rw_ask"
        && filesystem !== "workspace_rw_auto" && filesystem !== "workspace_ro_ask")
        throw error("open", "Desktop returned unknown filesystem mode")
      if (ui.current()?.viewId === next.viewId) setOpenedFilesystem({ viewId: next.viewId, mode: filesystem })
      const hostLoopback = await call({ method: "get_host_loopback", conversationId: conversation.id })
      if (typeof hostLoopback !== "boolean") throw error("open", "Desktop returned invalid localhost permission")
      if (ui.current()?.viewId === next.viewId) setOpenedHostLoopback({ viewId: next.viewId, enabled: hostLoopback })
      const folders = await call({ method: "get_read_only_folders", conversationId: conversation.id })
      if (!Array.isArray(folders) || !folders.every(path => typeof path === "string"))
        throw error("open", "Desktop returned invalid read-only directory list")
      if (ui.current()?.viewId === next.viewId) setOpenedReadOnlyFolders({ viewId: next.viewId, paths: folders })
      if (ui.current()?.viewId === next.viewId) {
        if (!secondary && recordHistory) window.desktopNative?.navigationVisit?.({ view: "home", conversationId: conversation.id })
      }
      void refreshDrafts(conversation.id).catch(report)
    } catch (cause) {
      failHistory(next.viewId, cause)
      throw cause
    }
  }
  useEffect(() => {
    let live = true
    let initialView: string | undefined
    let preferenceRecovery: Promise<void> | null = null
    const recoverPreferences = () => {
      if (preferenceRecovery) return
      const version = appearanceVersion.current
      const request = call({ method: "get_ui_preferences" })
        .then(value => {
          if (!live || version !== appearanceVersion.current) return
          const candidate = { method: "set_ui_preferences" as const, preferences: value }
          if (!isRequest(candidate))
            throw error("get_ui_preferences", "Chat Backend returned invalid appearance preferences")
          appearanceVersion.current++
          applyUiPreferencesSnapshot(candidate.preferences, setMaxRequestRetries)
        })
      preferenceRecovery = request
      void request.catch(report).finally(() => {
        if (preferenceRecovery === request) preferenceRecovery = null
      })
    }
    const receive = (event: HostEvent) => {
      if (event.type === "ui_preferences_changed") {
        appearanceVersion.current++
        if (event.preferences) applyUiPreferencesSnapshot(event.preferences, setMaxRequestRetries)
        else { setWebKeywordColor(event.webKeywordColor); recoverPreferences() }
        void fontLibrary.restore().catch(report)
        return
      }
      // Consent is Host-owned state and has no transcript/client-store
      // projection. Its events are handled by this Desktop view below.
      try {
      if (event.type !== "send_persisted"
        && event.type !== "terminal_unsandboxed_requested"
        && event.type !== "terminal_unsandboxed_resolved"
        && (event.type !== "render" || primaryProjection.acceptsRender())) ui.receive(event)
      } catch (cause) {
        if (event.type === "render" && historyReadiness.waitingFor(event.viewId))
          failHistory(event.viewId, cause)
        throw cause
      }
      if (event.type === "render" && ui.current()?.owner === event.conversationId
        && ui.current()?.viewId === event.viewId
        && primaryProjection.acceptsRender()
        && historyReadiness.acceptRender(event.viewId, event.change))
        setLoading(current => current?.viewId === event.viewId
          ? { ...current, historyReady: true, failure: undefined } : current)
      if (event.type === "send_persisted"
        && /^[1-9]\d*$/.test(event.throughPosition)) {
        sealedSends.current.set(`${event.conversationId}\0${event.sendId}`, {
          conversationId: event.conversationId, sendId: event.sendId,
          ...(event.rating === undefined ? {} : { rating: event.rating }),
        })
        applySealedSends(event.conversationId)
      }
      // A durable seal may arrive before the projection's final duration row.
      // The same receipt is reapplied only to that row, without repainting the
      // transcript or changing its scroll anchoring/other tool groups.
      if (event.type === "render") applySealedSends(event.conversationId)
      if (event.type === "activity" && event.activity.status !== "running")
        sendOwner.terminal(event.activity.conversationId, event.activity.sendId,
          event.activity.status, event.activity.retractUserMessage === true)
      if (event.type === "draft_queue") {
        try { acceptDrafts(event.conversationId, event.drafts) } catch (cause) { report(cause) }
      }
      if (event.type === "draft_confirmed") {
        // Only the native Request proof sends this event. Its receipt remains
        // visible briefly after the backend has correctly removed the draft.
        const { conversationId, draft } = event
        const key = `${conversationId}\0${draft.id}`
        if (!confirmedTimers.current.has(key)) {
          setConfirmedDrafts(current => ({
            ...current, [conversationId]: [...(current[conversationId] ?? []), draft],
          }))
          confirmedTimers.current.set(key, window.setTimeout(() => {
            confirmedTimers.current.delete(key)
            setConfirmedDrafts(current => ({
              ...current, [conversationId]: (current[conversationId] ?? [])
                .filter(item => item.id !== draft.id),
            }))
          }, 1300))
        }
      }
      if (event.type === "image_send_rejected" && ui.current()?.owner === event.conversationId)
        report(event.error)
      if (event.type === "file_undo_finished") setUndoLocked(current =>
        current[event.conversationId] === event.sendId
          ? Object.fromEntries(Object.entries(current).filter(([id]) => id !== event.conversationId))
          : current)
      if (event.type === "persistence") {
        persistenceEventsSeen.current.add(event.conversationId)
        if (ui.current()?.owner === event.conversationId) setPersistenceWarning(event.issue)
      }
      if (event.type === "workspace_access_requested") setPendingWorkspaceAccess(current =>
        current.some(item => item.requestId === event.approval.requestId) ? current : [...current, event.approval])
      if (event.type === "workspace_access_resolved") {
        setPendingWorkspaceAccess(current => current.filter(item => item.requestId !== event.requestId))
        setDecidingWorkspaceAccess(current => {
          const next = new Set(current); next.delete(event.requestId); return next
        })
      }
      if (event.type === "extension_deploy_requested") setPendingExtensionDeploy(current =>
        current.some(item => item.requestId === event.approval.requestId) ? current : [...current, event.approval])
      if (event.type === "extension_deploy_resolved") {
        setPendingExtensionDeploy(current => current.filter(item => item.requestId !== event.requestId))
        setDecidingExtensionDeploy(current => {
          const next = new Set(current); next.delete(event.requestId); return next
        })
      }
      if (event.type === "terminal_unsandboxed_requested") setPendingTerminalUnsandboxed(current =>
        current.some(item => item.requestId === event.approval.requestId) ? current : [...current, event.approval])
      if (event.type === "terminal_unsandboxed_resolved") {
        setPendingTerminalUnsandboxed(current => current.filter(item => item.requestId !== event.requestId))
        setDecidingTerminalUnsandboxed(current => {
          const next = new Set(current); next.delete(event.requestId); return next
        })
      }
      if (event.type === "catalog") {
        acceptCatalog(event.conversations, event.repositoryPaths)
      }
      if (event.type === "model_catalog" && event.revision > modelRevision.current) {
        modelRevision.current = event.revision
        setBootstrap(current => current ? { ...current, models: event.models } : current)
        // An extension registration updates the menu without changing the
        // currently selected model or remounting the active ChatContainer.
      }
      if (event.type === "mcp_catalog") { try { acceptMcp(event) } catch (cause) { report(cause) } }
      if (event.type === "error") showHostError(event.error, event.noticeId)
    }
    // Resync tracks only the event/viewport fields it needs; retain the
    // complete Desktop protocol types for delivery to this UI adapter.
    let resyncCatalogRevision = catalogRevision.current
    const resync = createResyncController<HostEvent, DesktopResync>({
      current: () => primaryProjection.offloaded() ? null : ui.current(),
      async request(conversationId, viewId) {
        resyncCatalogRevision = catalogRevision.current
        try {
          const value = await call({ method: "resync", conversationId, viewId })
          if (value === null) {
            if (openedHistoryView.current === viewId && historyReadiness.waitingFor(viewId))
              throw error("resync", "Chat Backend không trả về lịch sử đã mở")
            return null
          }
          if (!isResync(value)) throw error("resync", "Invalid Chat Workspace catch-up snapshot")
          return value
        } catch (cause) {
          if (openedHistoryView.current === viewId && historyReadiness.waitingFor(viewId))
            failHistory(viewId, cause)
          throw cause
        }
      },
      apply(snapshot, changes) {
        if (primaryProjection.offloaded()) return
        try {
          if (!ui.resync(snapshot, changes)) return
        } catch (cause) {
          if (historyReadiness.waitingFor(snapshot.viewId)) failHistory(snapshot.viewId, cause)
          throw cause
        }
        if (historyReadiness.acceptResync(snapshot.viewId))
          setLoading(current => current?.viewId === snapshot.viewId
            ? { ...current, historyReady: true, failure: undefined } : current)
        applySealedSends(snapshot.conversationId)
        for (const activity of snapshot.activities)
          if (activity.status !== "running")
            sendOwner.terminal(activity.conversationId, activity.sendId, activity.status,
              activity.retractUserMessage === true)
        sendOwner.recoverOrphans(snapshot.conversationId, new Set(snapshot.activities
          .filter(activity => activity.status === "running").map(activity => activity.sendId)))
        // Restore native/Send failures missed during an SSE gap. The same ID
        // is used by live events, so focus/resync never duplicates a banner.
        for (const notice of snapshot.errorNotices ?? [])
          showHostError(notice.error, notice.id)
        void refreshDrafts(snapshot.conversationId).catch(report)
        if (!changes.catalog && resyncCatalogRevision === catalogRevision.current)
          acceptCatalog(snapshot.conversations)
        setPersistenceWarning(ui.persistenceIssue(snapshot.conversationId))
      },
      receive,
      report,
    })
    resyncCurrent.current = resync.resync
    beginHistoryPage.current = resync.beginPage
    // Reconcile approval prompts after a lost-focus/resubscribe gap. The
    // ordinary transcript resync contains rendered rows but not outstanding
    // decisions, so restore the latter independently from Host ownership.
    let approvalRevision = 0
    let approvalTransportFailureReported = false
    const requestPending = async (method: "workspace_access_pending" | "extension_deploy_pending" | "terminal_unsandboxed_pending") => {
      // This refresh has its own one-shot reporter so a temporary network
      // failure is not painted repeatedly on every focus/reconnect attempt.
      const result = await desktop.request({ method })
      if (result.error) throw result.error
      return result.value
    }
    const refreshApprovals = async () => {
      const revision = ++approvalRevision
      try {
        const value = await requestPending("workspace_access_pending")
        if (!live || revision !== approvalRevision) return
        if (!Array.isArray(value) || !value.every(item => object(item)
          && typeof item.requestId === "string" && typeof item.conversationId === "string"
          && typeof item.sendId === "string" && typeof item.toolCallId === "string"
          && typeof item.path === "string"))
          throw error("workspace_access_pending", "Desktop returned invalid pending approvals")
        setPendingWorkspaceAccess(value as WorkspaceAccessApproval[])
        const deployments = await requestPending("extension_deploy_pending")
        if (!live || revision !== approvalRevision) return
        if (!Array.isArray(deployments) || !deployments.every(item => object(item)
          && typeof item.requestId === "string" && typeof item.conversationId === "string"
          && typeof item.sendId === "string" && typeof item.toolCallId === "string"
          && typeof item.extensionId === "string" && typeof item.install === "boolean"))
          throw error("extension_deploy_pending", "Desktop returned invalid pending deploy approvals")
        setPendingExtensionDeploy(deployments as ExtensionDeployApproval[])
        const terminals = await requestPending("terminal_unsandboxed_pending")
        if (!live || revision !== approvalRevision) return
        if (!Array.isArray(terminals) || !terminals.every(item => object(item)
          && typeof item.requestId === "string" && typeof item.conversationId === "string"
          && typeof item.sendId === "string" && typeof item.toolCallId === "string"
          && Array.isArray(item.commands) && item.commands.length > 0
          && item.commands.every((command: unknown) => typeof command === "string")
          && (item.childIndex === undefined || typeof item.childIndex === "number"
            && Number.isSafeInteger(item.childIndex) && item.childIndex >= 0)
          && (item.childId === undefined || typeof item.childId === "string")))
          throw error("terminal_unsandboxed_pending", "Desktop returned invalid pending TerminalRun approvals")
        setPendingTerminalUnsandboxed(terminals as TerminalUnsandboxedApproval[])
        approvalTransportFailureReported = false
      } catch (cause) {
        if (!live || revision !== approvalRevision) return
        const disconnected = object(cause) && cause.operation === "chat_api"
          && cause.type === "dependency_error"
        if (!disconnected || !approvalTransportFailureReported) report(cause)
        approvalTransportFailureReported = disconnected
      }
    }
    let catalogCatchup: Promise<void> | undefined
    const catchupCatalog = () => {
      if (secondary || catalogCatchup) return
      const revision = catalogRevision.current
      const task = call({ method: "bootstrap" }).then(value => {
        if (!live || revision !== catalogRevision.current) return
        if (!isBootstrap(value)) throw error("catalog", "Invalid Workspace catalog catch-up snapshot")
        acceptCatalog(value.conversations, value.repositoryPaths)
      }).catch(report).finally(() => { if (catalogCatchup === task) catalogCatchup = undefined })
      catalogCatchup = task
    }
    const stop = desktop.subscribe(event => {
      if (event.type === "terminal_unsandboxed_requested"
        || event.type === "terminal_unsandboxed_resolved") receive(event)
      // resync.receive tracks every incoming row ID while reading. This is
      // unnecessary O(rows) work in Host even if ui.receive is suppressed.
      else if (event.type !== "render" || primaryProjection.acceptsRender())
        resync.receive(event)
      // EventSource reconnects independently of focus. Restore pending
      // approvals after its reconnection too, without resetting visible
      // approvals merely because one HTTP request temporarily failed.
      if (event.type === "resync_required") {
        void refreshApprovals(); refreshMcp(); recoverPreferences()
        catchupCatalog()
        if (!secondary) void refreshNavigationActivities().catch(report)
      }
    })
    const stopFolders = desktop.subscribeReadonlyFolderEvents?.(event => {
      const current = ui.current()
      if (!current || current.owner !== event.conversationId) return
      if (event.type === "readonly_folder_selection")
        setOpenedReadOnlyFolders({ viewId: current.viewId, paths: event.paths })
      else setReadonlyDirectoryChange({
        viewId: current.viewId, directories: event.directories, revision: ++readonlyRevision.current,
      })
    })
    const onFocus = () => {
      resync.resync(); void refreshApprovals(); refreshMcp(); recoverPreferences()
      if (!secondary) void refreshNavigationActivities().catch(report)
      const active = ui.current()
      if (active) void refreshDrafts(active.owner).catch(report)
    }
    const onVisible = () => { if (document.visibilityState === "visible") onFocus() }
    window.addEventListener("focus", onFocus)
    window.addEventListener("pageshow", onFocus)
    document.addEventListener("visibilitychange", onVisible)
    refreshMcp()
    const bootstrapAppearanceVersion = appearanceVersion.current
    const bootstrapCatalogRevision = catalogRevision.current
    void call({ method: "bootstrap" }).then(async value => {
      if (!live) return undefined
      if (!isBootstrap(value)) throw error("bootstrap", "Desktop returned invalid menu data")
      if (appearanceVersion.current === bootstrapAppearanceVersion)
        applyUiPreferencesSnapshot(value.uiPreferences, setMaxRequestRetries)
      modelRevision.current = Math.max(modelRevision.current, value.modelCatalogRevision ?? 0)
      setBootstrap(value)
      if (bootstrapCatalogRevision === catalogRevision.current)
        acceptCatalog(value.conversations, value.repositoryPaths ?? value.conversations.map(item => item.repositoryPath))
      for (const { conversationId, issue } of value.persistenceIssues ?? []) {
        if (!persistenceEventsSeen.current.has(conversationId)) ui.receive({ type: "persistence", conversationId, issue })
      }
      setPendingWorkspaceAccess(value.pendingWorkspaceAccess)
      setPendingExtensionDeploy(value.pendingExtensionDeploy ?? [])
      setPendingTerminalUnsandboxed(value.pendingTerminalUnsandboxed ?? [])
      for (const event of value.activeSends) ui.activity.observe(event)
      const model = value.models.find(item => item.model_id === value.activeModelId)
      ui.setDefaultContextLimit(model?.context_limit ?? 0)
      if (secondary && !secondaryConversationId && activation && "draftRepositoryPath" in activation
        && typeof activation.draftRepositoryPath === "string") {
        showNewChat(activation.draftRepositoryPath)
        return undefined
      }
      const selected = catalogRef.current.find(item => item.id === (secondaryConversationId ?? value.selectedId))
      if (!selected && !secondary && value.newChatRepositoryPath) {
        showNewChat(value.newChatRepositoryPath)
        return undefined
      }
      if (!selected) throw error("bootstrap", "Initial conversation is missing")
      if (!secondary && selected.chat_vendor && window.desktopNative?.vendorConversations) {
        const ordinary = catalogRef.current.find(item => !item.chat_vendor)
        if (ordinary) await open(ordinary, false)
        else if (independent) showNewChat(selected.repositoryPath)
      }
      const opening = open(selected, !secondary)
      initialView = ui.current()?.viewId
      await opening
      resync.resync()
      return undefined
    }).catch(cause => { if (live) {
      report(cause)
      if (!initialView || ui.current()?.viewId === initialView)
        setStartupError(object(cause) && typeof cause.message === "string" ? cause.message : "Không thể mở Desktop")
    } })
    return () => {
      live = false; ++approvalRevision; resync.dispose(); stop(); stopFolders?.(); banner.dispose()
      const released = ui.current()
      // A submitted Send owns its dispatch independently of this component.
      // Wait for its receipt before releasing the presentation registration.
      if (released) void Promise.allSettled([...submissions.current]).then(async () => {
        try {
          const result = await desktop.request({ method: "release_view", conversationId: released.owner, viewId: released.viewId })
          if (result.error) shared.report(result.error)
        } finally { released.buffer.clear() }
      }).catch(shared.report)
      resyncCurrent.current = () => {}
      beginHistoryPage.current = () => () => {}
      for (const timer of confirmedTimers.current.values()) window.clearTimeout(timer)
      confirmedTimers.current.clear()
      window.removeEventListener("focus", onFocus)
      window.removeEventListener("pageshow", onFocus)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])
  const navigationItems = useMemo<ConversationNavigationItem[]>(() => {
    const groups = new Map<string, Conversation[]>()
    for (const path of repositoryPaths) groups.set(path, [])
    for (const conversation of conversations) {
      const group = groups.get(conversation.repositoryPath) ?? []
      group.push(conversation); groups.set(conversation.repositoryPath, group)
    }
    return [...groups].map(([path, group]) => ({ kind: "repository", path,
      name: path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path,
      conversations: group.map(item => ({ kind: "conversation", id: item.id, title: item.title,
        opensOutsidePrimary: !!item.chat_vendor && !!window.desktopNative?.vendorConversations,
        icon: item.chat_vendor ? <VendorIcon extensionId={item.chat_vendor.extension_id}/>
          : <span className="hh-vendor-navigation-icon" aria-label="Harness"><img src="./homegrowth_harness.svg" alt=""/></span> })) }))
  }, [conversations, repositoryPaths])
  // The embedded navigation SDK can still optimistically select a clicked row
  // before its Host request is dispatched. Vendor rows open outside the primary
  // chat, so the application must not let that selection replace the main one.
  // This also protects packaged SDK copies during rollout.
  const primaryNavigationState = useMemo(() => ({
    ...ui.navigation,
    open(conversationId: string | null, repositoryPath: string | null) {
      if (conversationId && window.desktopNative?.vendorConversations
        && conversations.some(item => item.id === conversationId && item.chat_vendor)) return
      ui.navigation.open(conversationId, repositoryPath)
    },
  }), [ui, conversations])
  const navigate = async (request: ConversationNavigationRequest) => {
    if (request.type === "select_conversation") {
      const selected = conversations.find(item => item.id === request.conversationId)
      if (selected) await open(selected)
      return
    }
    if (request.type === "open_conversation_in_sidebar") {
      const conversation = conversations.find(item => item.id === request.conversationId)
      if (!conversation) throw error("open_sidebar", "Sidebar target is unavailable")
      if (conversation.chat_vendor && window.desktopNative?.vendorConversations)
        await window.desktopNative.vendorConversations.open(conversation)
      else shared.openSidebar(conversation)
      return
    }
    if (request.type === "rename_conversation") {
      const result = await call({ method: "rename_conversation", conversationId: request.conversationId, title: request.title })
      if (!object(result) || result.renamedId !== request.conversationId || typeof result.title !== "string"
        || !Array.isArray(result.conversations))
        throw error("rename_conversation", "Desktop did not confirm conversation rename")
      acceptCatalog(result.conversations as Conversation[])
      return
    }
    if (request.type === "copy_conversation_title") {
      const conversation = conversations.find(item => item.id === request.conversationId)
      if (!conversation) throw error("copy_conversation_title", "Conversation no longer exists")
      await copyText(conversation.title)
      return
    }
    if (request.type === "copy_conversation_database_path") {
      const id = request.conversationId
      if (!id || !conversations.some(conversation => conversation.id === id))
        throw error("copy_conversation_database_path", "Không xác định được ID hội thoại.")
      const result = await call({ method: "get_conversation_database_path", conversationId: id })
      if (!object(result) || result.conversationId !== id
        || typeof result.databasePath !== "string" || !result.databasePath.trim())
        throw error("copy_conversation_database_path", "Backend không trả đường dẫn database hợp lệ.")
      await copyText(result.databasePath)
      return
    }
    if (request.type === "delete_conversation") {
      const deleted = conversations.find(item => item.id === request.conversationId)
      const result = await call({ method: "delete_conversation", conversationId: request.conversationId })
      if (!object(result) || result.deletedId !== request.conversationId || !Array.isArray(result.conversations))
        throw error("delete_conversation", "Desktop did not confirm conversation deletion")
      const remaining = result.conversations as Conversation[]
      acceptCatalog(remaining, Array.isArray(result.repositoryPaths) ? result.repositoryPaths as string[] : undefined)
      const wasCurrent = ui.current()?.owner === request.conversationId
      ui.forget(request.conversationId)
      sendOwner.forgetConversation(request.conversationId)
      setRecoveredSends(current => {
        const next = { ...current }; delete next[request.conversationId]; return next
      })
      setDraftQueues(current => {
        const next = { ...current }; delete next[request.conversationId]; return next
      })
      window.desktopNative?.navigationForgetConversation?.(request.conversationId)
      if (wasCurrent) {
        if (!secondary) window.desktopNative?.clearRepositorySelection?.()
        setView(null); setOpenedModel(null); setOpenedAccess(null); setOpenedHostLoopback(null); setLoading(null)
        historyReadiness.reset()
        setRightPanel(null)
        const next = remaining.find(item => item.id === result.selectedId)
        // Deletion is already committed. A subsequent open/create failure must
        // not make the confirmation dialog claim that deletion failed.
        if (next) void open(next).catch(report)
        else if (typeof result.newChatRepositoryPath === "string") showNewChat(result.newChatRepositoryPath)
        else if (deleted) void rememberNewChat(deleted.repositoryPath).catch(report)
      }
      return
    }
    const path = request.type === "add_repo" ? await desktop.chooseRepository()
      : request.repositoryPath ?? ui.navigation.snapshot().repositoryPath
    if (!path) return
    await rememberNewChat(path)
  }
  useEffect(() => {
    if (secondary || !window.desktopNative?.chatSurfaces) return
    const stopPromotion = window.desktopNative.chatSurfaces.onPromoted?.(value => {
      const grant = primaryDraftRef.current
      if (!grant || value.surfaceId !== `hh-chat-primary:${grant.intentId}` || !value.conversationId) return
      const actual = { id: value.conversationId, repositoryPath: grant.repositoryPath,
        title: t("composer.newConversation") }
      void open(actual, true, undefined, true).catch(report)
    })
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ surfaceId?: unknown; intent?: unknown }>).detail
      if (typeof detail?.surfaceId !== "string" || !object(detail.intent)
        || detail.intent.type !== "new_conversation" || typeof detail.intent.repositoryPath !== "string") return
      const surfaceId = detail.surfaceId
      const request = { type: "new_conversation" as const, repositoryPath: detail.intent.repositoryPath }
      if (surfaceId === `hh-chat-primary:${primaryDraftRef.current?.intentId ?? view?.viewId}`) {
        void navigate(request).catch(report)
      } else if (surfaceId.startsWith("hh-chat-sidebar:")) {
        void rememberNewChat(request.repositoryPath).catch(report)
      } else if (surfaceId.startsWith("hh-chat-vendor:")) {
        const source = conversations.find(item => item.chat_vendor
          && surfaceId.startsWith(`hh-chat-vendor:${item.id}:`))
        if (source) void window.desktopNative?.vendorConversations?.createFrom(source).catch(report)
      }
    }
    window.addEventListener("hh:chat-surface-navigation", receive)
    return () => { stopPromotion?.(); window.removeEventListener("hh:chat-surface-navigation", receive) }
  }, [secondary, view?.viewId, conversations, shared])
  const send = (input: ChatInput, onPrepared?: () => void) => {
    const result = sendOwner.dispatch(input, {
    current: () => ui.current(),
    running: owner => ui.activity.running(owner),
    isRunning: owner => ui.activity.isRunning(owner),
    optimistic: (owner, candidate) => {
      // Keep the sidebar responsive across navigation before Host activity arrives.
      // This intent does not enable Session controls or intervention queueing.
      const rollbackPending = ui.activity.beginPending(owner, candidate.id)
      const rollbackRow = ui.optimistic(owner, candidate)
      return () => { rollbackPending(); rollbackRow() }
    },
    optimisticCancel: (owner, sendId) => ui.optimisticCancel(owner, sendId),
    request: call,
    waitAccess: owner => accessWrites.current.get(owner),
    // The obsolete footer status row was removed entirely. Send lifecycle
    // continues through the durable activity receipts and native tool/retry
    // rows; these SDK callbacks remain no-op for wire compatibility.
    status: () => {},
    clearStatus: () => {},
    onNewSend: owner => setRecoveredSends(previous => {
      if (!previous[owner]) return previous
      const next = { ...previous }; delete next[owner]; return next
    }),
    onPrepared,
    report: shared.report,
    })
    if (result instanceof Promise) {
      submissions.current.add(result)
      void result.then(() => submissions.current.delete(result), () => submissions.current.delete(result))
    }
    return result
  }
  const submitNewChatInternal = async (draft: NewChat, input: ChatInput, onPrepared?: () => void): Promise<boolean> => {
    if (newChatRef.current !== draft || draft.pending) return false
    const frozen = structuredClone(input)
    const permissions = { ...draft.permissions }
    const journal = "hh.chat_workspace.first_send." + draft.intentId
    try {
      // The local intent is never a conversation ID. Write recovery before
      // discarding the input; the backend durably binds this intent to one ID.
      window.localStorage.setItem(journal, JSON.stringify({
        intentId: draft.intentId, repositoryPath: draft.repositoryPath, input: frozen, permissions,
      }))
    } catch (cause) { report(cause); return false }
    draft.pending = true
    draft.buffer.push({ type: "user", id: frozen.id, inputId: frozen.id,
      content: frozen.text, images: frozen.images, timestampMs: Date.now() })
    onPrepared?.()
    let dispatched = false
    let actual: Conversation | undefined
    let bound: ChatInput | undefined
    try {
      const created = await call({ method: "create", repositoryPath: draft.repositoryPath,
        intentId: draft.intentId, select: false })
      if (!object(created) || typeof created.id !== "string" || !created.id
        || typeof created.repositoryPath !== "string")
        throw error("create", "Invalid conversation creation receipt")
      actual = { id: created.id, repositoryPath: created.repositoryPath, title: t("composer.newConversation") }
      const images = await Promise.all((frozen.images ?? []).map(async attachment => {
        const stage = draft.images.get(attachment.id)
        if (!stage || !desktop.uploadImage) throw error("image_upload", "Staged image is unavailable")
        return desktop.uploadImage(actual!.id, stage.file, () => {})
      }))
      for (const [field, value] of Object.entries(permissions)) {
        if (field === "access" && typeof value === "string") await call({ method: "set_access", conversationId: actual.id, access: value })
        if (field === "filesystem_mode" && typeof value === "string") {
          if (value !== "workspace_rw_deny" && value !== "workspace_rw_ask" && value !== "workspace_rw_auto" && value !== "workspace_ro_ask")
            throw error("set_filesystem_mode", "Invalid permission mode")
          await call({ method: "set_filesystem_mode", conversationId: actual.id, mode: value })
        }
        if (field === "host_loopback" && typeof value === "boolean") await call({ method: "set_host_loopback", conversationId: actual.id, enabled: value })
      }
      bound = { ...frozen, conversationId: actual.id, ...(images.length ? { images } : {}) }
      sendOwner.begin({ ...bound, conversationId: actual.id })
      sendOwner.markDispatched(actual.id, frozen.id)
      dispatched = true
      const receipt = await call({ method: "send", input: bound })
      if (!object(receipt) || receipt.sendId !== frozen.id || typeof receipt.accepted !== "boolean")
        throw error("send", "Uncorrelated first Send receipt")
      if (!receipt.accepted) {
        dispatched = false
        sendOwner.terminal(actual.id, frozen.id, "failed", true)
        throw error("send", "Native did not accept the first Send")
      }
      sendOwner.wasFailed(frozen.id, actual.id)
      window.localStorage.removeItem(journal)
      if (newChatRef.current === draft && !closingSurface.current) {
        try {
          if (secondary) {
            if (!window.hhChatSurface?.promote) throw error("promote", "Native draft promotion is unavailable")
            await window.hhChatSurface.promote(actual.id)
          }
          await open(actual, !secondary, { draft, input: bound })
        } catch (cause) { report(cause) }
      }
      if (newChatRef.current !== draft || closingSurface.current) {
        for (const image of draft.images.values()) URL.revokeObjectURL(image.url)
        draft.images.clear()
      }
      return true
    } catch (cause) {
      const original = normalize_error(cause, { source: "chat_workspace", operation: "first_send" })
      if (!dispatched) {
        draft.pending = false
        draft.buffer.reconcileSnapshot(draft.buffer.snapshot().filter(row => row.id !== frozen.id))
        if (newChatRef.current === draft)
          setNewChatRecovery(previous => ({ revision: (previous?.revision ?? 0) + 1,
            input: { id: frozen.id, conversationId: draft.intentId, text: frozen.text,
              images: frozen.images, mcpMentions: frozen.mcpMentions } }))
      }
      // An uncertain admission remains locked, never silently duplicated.
      draft.buffer.push({ type: "error", id: "first-send:" + frozen.id, sendId: frozen.id, error: original })
      report(original)
      return false
    }
  }
  const submitNewChat = (draft: NewChat, input: ChatInput, onPrepared?: () => void) => {
    const submitted = submitNewChatInternal(draft, input, onPrepared)
    submissions.current.add(submitted)
    void submitted.then(() => submissions.current.delete(submitted), () => submissions.current.delete(submitted))
    return submitted
  }
  const navigateTo = useRef<(location: DesktopNavigationLocation) => Promise<void>>(async () => undefined)
  navigateTo.current = async location => {
    const active = ui.current()
    if (!active || active.owner !== location.conversationId) {
      const selected = conversations.find(item => item.id === location.conversationId)
      if (!selected) throw error("navigation_history", "Conversation no longer exists", [
        { conversationId: location.conversationId },
      ])
      await open(selected, false)
    }
  }
  useEffect(() => secondary ? undefined : window.desktopNative?.setNavigationHandler?.(async location => {
    try { await navigateTo.current(location) }
    catch (cause) { report(cause); throw cause }
  }), [])
  useEffect(() => {
    if (!secondaryConversationId || inline) return
    const conversation = conversations.find(item => item.id === secondaryConversationId)
    if (conversation) window.desktopNative?.pages?.update("chat-workspace", { id: conversation.id, title: conversation.title })
  }, [conversations, secondaryConversationId, inline])
  const restoredSelection = view && openedModel?.viewId === view.viewId ? openedModel.selection : null
  const restoredPermission = view && openedAccess?.viewId === view.viewId ? openedAccess.id : null
  const restoredFilesystem = view && openedFilesystem?.viewId === view.viewId
    ? openedFilesystem.mode : null
  const restoredHostLoopback = view && openedHostLoopback?.viewId === view.viewId
    ? openedHostLoopback.enabled : null
  const restoredReadOnlyFolders = view && openedReadOnlyFolders?.viewId === view.viewId
    ? openedReadOnlyFolders.paths : null
  const listReadonlyDirectory = useCallback((path: string) => {
    if (!view) return Promise.reject(error("list_directory", "No active conversation"))
    return desktop.listExplorerDirectory(view.owner, path)
  }, [view?.owner])
  const activeConversationRunning = !!view && ui.activity.isRunning(view.owner)
  const composerRestored = !!restoredSelection && restoredPermission !== null
    && restoredFilesystem !== null && restoredHostLoopback !== null && restoredReadOnlyFolders !== null
  const composerAvailabilityState = composerAvailability(composerRestored, activeConversationRunning)
  const vendorId = conversations.find(item => item.id === view?.owner)?.chat_vendor?.extension_id
  const presentedModels = useMemo(() => bootstrap?.models.filter(model => !vendorId || model.extension_id === vendorId).map(model => restoredSelection && model.model_id === restoredSelection.model_id
      && (restoredSelection.reasoning_effort === undefined || model.reasoning_efforts.includes(restoredSelection.reasoning_effort))
      ? { ...model, ...(restoredSelection.reasoning_effort === undefined
        ? {} : { reasoning_effort: restoredSelection.reasoning_effort }) } : model) ?? [],
    [bootstrap?.models, vendorId, restoredSelection?.model_id, restoredSelection?.reasoning_effort])
  const selectionAvailable = presentedModels.some(model => model.model_id === restoredSelection?.model_id
    && (restoredSelection.reasoning_effort === undefined ? model.reasoning_efforts.length === 0
      : model.reasoning_efforts.includes(restoredSelection.reasoning_effort)))
  const composerItems = useMemo(() => bootstrap ? [
    ...menuItems({ models: presentedModels,
      activeModelId: restoredSelection?.model_id ?? bootstrap.activeModelId, contextUsageBuffer: usage }),
    { id: "filesystem_mode", label: t("composer.files"), placement: "permission" as const,
      selectedIndex: Math.max(0, filesystemPermissionOptions.findIndex(choice =>
        choice.value === (restoredFilesystem ?? "workspace_rw_deny"))),
      options: filesystemPermissionOptions.map(choice => ({ ...choice,
        label: t(filesystemLocaleKeys[choice.value][0]),
        description: t(filesystemLocaleKeys[choice.value][1]) })) },
    { id: "access", label: t("composer.network"), placement: "permission" as const,
      selectedIndex: Math.max(0, bootstrap.accessOptions.findIndex(item => item.id === restoredPermission)),
      options: bootstrap.accessOptions.map(item => item.network_access === "none"
         ? { label: t("composer.off"), description: t("composer.networkDisabled"), value: item.id, icon: "globe-off" as const }
         : { label: t("composer.allow"), description: t("composer.networkEnabled"), value: item.id, icon: "globe" as const }) },
    { id: "host_loopback", label: t("composer.local"), placement: "permission" as const,
      selectedIndex: restoredHostLoopback === true ? 1 : 0,
      options: hostLoopbackPermissionOptions.map(choice => ({ ...choice,
        label: t(choice.value ? "composer.allow" : "composer.off"),
        description: t(choice.value ? "permissions.loopbackOnDescription" : "permissions.loopbackOffDescription") })) },
  ] : [], [bootstrap, usage, presentedModels, restoredSelection?.model_id,
    restoredPermission, restoredFilesystem, restoredHostLoopback, locale])
  const chat = view && (secondary || independent)
    ? <ChatContainer loadContainer={loadChatContainer} selectionCore={selectionCore} key={view.viewId} renderBuffer={view.buffer} conversationId={view.owner}
    terminalRequestBuffer={{ push: request => {
      if (request.type !== "finish_early") return
      const current = ui.current()
      if (!current || current.owner !== view.owner || current.viewId !== view.viewId)
        return Promise.reject(error("terminal_finish_early", "Terminal view is no longer active"))
      const activeSend = ui.activity.running(current.owner)
      if (!activeSend || request.sendId && request.sendId !== activeSend.sendId)
        return Promise.reject(error("terminal_finish_early", "Terminal Send is no longer active"))
      // The backend independently proves the active Send, tool call, native
      // allocation and PTY=false before forwarding this command.
      return call({ method: "terminal_finish_early", conversationId: current.owner,
        sendId: activeSend.sendId, toolCallId: request.toolCallId,
        terminalId: request.terminalId, message: request.message }).then(() => undefined)
    } }}
    onUndoFiles={async (conversationId, sendId) => {
      setUndoLocked(current => ({ ...current, [conversationId]: sendId }))
      const result = await desktop.request({ method: "undo_files", conversationId, sendId })
      if (result.error !== null) {
        // These named rejections occur before the native batch is launched.
        // A transport/ambiguous process error NEVER unlocks the UI.
        if (result.error.source === "chat_workspace" && result.error.operation === "file_undo"
          && ["state_error", "validation_error", "permission_error", "storage_error", "filesystem_error"].includes(result.error.type))
          setUndoLocked(current => current[conversationId] === sendId
            ? Object.fromEntries(Object.entries(current).filter(([id]) => id !== conversationId))
            : current)
        throw result.error
      }
    }}
    onCopySession={async sendId => {
      const current = ui.current()
      if (!current || current.owner !== view.owner || current.viewId !== view.viewId)
        throw error("copy_session_raw", "Đã chuyển sang hội thoại khác")
      // The backend validates that this exact Send is sealed and reads the
      // canonical DB event JSON, never the UI buffer or provider model text.
      // Iterate bounded pages so very long Sessions are not clipped by a
      // single Hub/HTTP frame. Clipboard receives only the finished aggregate.
      const pieces: string[] = []
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const result = await call({ method: "copy_session_raw",
          conversationId: view.owner, sendId, ...(cursor ? { cursor } : {}) })
        if (!object(result) || typeof result.text !== "string"
          || (result.nextCursor !== undefined && (typeof result.nextCursor !== "string"
            || !result.nextCursor || cursors.has(result.nextCursor))))
          throw error("copy_session_raw", "Backend trả về trang dữ liệu phiên không hợp lệ")
        pieces.push(result.text)
        cursor = result.nextCursor as string | undefined
        if (cursor) cursors.add(cursor)
      } while (cursor)
      await copyText(pieces.join(""))
    }}
    onRateSession={async (sendId, rating) => {
      const current = ui.current()
      if (!current || current.owner !== view.owner || current.viewId !== view.viewId)
        throw error("rate_session", "Đã chuyển sang hội thoại khác")
      const result = await call({ method: "rate_session",
        conversationId: view.owner, sendId, rating })
      if (!object(result) || result.rating !== rating)
        throw error("rate_session", "Backend chưa xác nhận đã lưu đánh giá")
      // WorkDurationRow updates only the clicked like/dislike selection after
      // this durable response. Do NOT replace its transcript row: that forced
      // a global render-buffer snapshot and repainted unrelated buttons and
      // historical rows. On remount/history fetch the DB already owns rating.
      const key = `${view.owner}\0${sendId}`
      const receipt = sealedSends.current.get(key)
      if (receipt) sealedSends.current.set(key, { ...receipt, rating })
    }}
    hostOverviewAnchor={!!mountOverview}
    showHeader={!secondary && !externalHeader}
    recoveredSend={recoveredSends[view.owner]}
    conversationTitle={conversations.find(item => item.id === view.owner)?.title ?? t("composer.newConversation")}
    onNewConversation={() => {
      const selected = conversations.find(item => item.id === view.owner)
      if (!selected) return
      if (window.hhChatSurface?.navigate) {
        void window.hhChatSurface.navigate({ type: "new_conversation", repositoryPath: selected.repositoryPath }).catch(report)
        return
      }
      if (selected.chat_vendor && window.desktopNative?.vendorConversations) {
        void window.desktopNative.vendorConversations.createFrom(selected).catch(report)
        return
      }
      void navigate({ type: "new_conversation", repositoryPath: selected.repositoryPath }).catch(report)
    }}
    transcriptLoading={waitingForView && promotedViewId !== view.viewId}
    composerLoading={composerAvailabilityState.loading && promotedViewId !== view.viewId}
    transcriptOverlay={loading?.viewId === view.viewId && loading.failure
      ? <ConversationLoading failure={loading.failure} onRetry={() => {
          const conversation = conversations.find(item => item.id === view.owner)
          if (conversation) void open(conversation, false).catch(report)
        }}/> : undefined}
    onReady={onChatReady} onLoadError={cause => report(normalize_error(cause,
      { source: "ui", operation: "load_region" }))}
    // The outer ChatContainer is keyed by viewId already. Do not discard a
    // draft when pending settings finally restore into an active conversation.
    composerSelectionKey={view.viewId}
    unavailableModelId={vendorId && restoredSelection && !selectionAvailable
      ? restoredSelection.model_id : undefined}
    restoredModelSelection={restoredSelection ?? undefined}
    onModelSelectionChange={selection => { if (vendorId) setOpenedModel({ viewId: view.viewId, selection }) }}
    onComposerSelectionSnapshot={items => {
      if (vendorId && !selectionAvailable) return
      const owner = view.owner, viewId = view.viewId
      const previous = composerSnapshotWrites.current.get(owner)
      const write = (previous ?? Promise.resolve()).catch(() => undefined)
        .then(async () => {
          await call({ method: "composer_snapshot", conversationId: owner, viewId, items })
        })
      composerSnapshotWrites.current.set(owner, write)
      void write.catch(report).finally(() => {
        if (composerSnapshotWrites.current.get(owner) === write)
          composerSnapshotWrites.current.delete(owner)
      })
    }}
    inputBuffer={{ push: send }} queuedDrafts={{
      drafts: draftQueues[view.owner] ?? [],
      confirmed: confirmedDrafts[view.owner] ?? [],
      onRemove: async draftId => {
        try { await call({ method: "remove_draft", conversationId: view.owner, draftId }) }
        catch (cause) { report(cause) }
      },
      onConfirm: async draftId => {
        try { await call({ method: "confirm_draft", conversationId: view.owner, draftId }) }
        catch (cause) { report(cause) }
      },
      onEdit: async (draftId, text) => {
        try { await call({ method: "edit_draft", conversationId: view.owner, draftId, text }) }
        catch (cause) { report(cause); throw cause }
      },
    }} canSend={(!waitingForView || promotedViewId !== view.viewId) && composerAvailabilityState.canSend && !undoLocked[view.owner]
      && !historyFailure && (!vendorId || selectionAvailable)}
    canCancel={composerAvailabilityState.canCancel}
     onPause={async () => {
       const active = ui.activity.running(view.owner)
       if (!active) throw error("pause", "No active Session")
       await call({ method: "pause", conversationId: view.owner, sendId: active.sendId })
     }}
     onResume={async () => {
       const active = ui.activity.running(view.owner)
       if (!active) throw error("resume", "No active Session")
       await call({ method: "resume", conversationId: view.owner, sendId: active.sendId })
     }}
    connectedMcpServers={connectedMcpServers} onAddPanelOpen={refreshMcp}
    uploadImage={desktop.uploadImage
      ? (file, onProgress) => desktop.uploadImage!(view.owner, file, onProgress) : undefined}
    imageUrl={desktop.imageUrl ? id => desktop.imageUrl!(view.owner, id) : undefined}
    onImageError={(_message, failure, operation) => report(normalize_error(failure,
      { source: "chat_workspace", operation }))}
    activeSession={ui.activity.running(view.owner)}
    pendingWorkspaceAccess={pendingWorkspaceAccess.filter(item => item.conversationId === view.owner
      && !decidingWorkspaceAccess.has(item.requestId))}
    pendingExtensionDeploy={pendingExtensionDeploy.filter(item => item.conversationId === view.owner
      && !decidingExtensionDeploy.has(item.requestId))}
    pendingTerminalUnsandboxed={pendingTerminalUnsandboxed.filter(item => item.conversationId === view.owner
      && !decidingTerminalUnsandboxed.has(item.requestId))}
    onTerminalUnsandboxedDecision={(requestId, allow) => {
      const selected = pendingTerminalUnsandboxed.find(item => item.requestId === requestId
        && item.conversationId === view.owner)
      if (!selected || decidingTerminalUnsandboxed.has(requestId)) return
      setDecidingTerminalUnsandboxed(current => new Set(current).add(requestId))
      void call({ method: "terminal_unsandboxed_decision", conversationId: view.owner, requestId, allow })
        .then(() => setPendingTerminalUnsandboxed(current => current.filter(item => item.requestId !== requestId)))
        .catch(cause => { report(cause); setDecidingTerminalUnsandboxed(current => {
          const next = new Set(current); next.delete(requestId); return next
        }) })
    }}
    onExtensionDeployDecision={(requestId, allow) => {
      const selected = pendingExtensionDeploy.find(item => item.requestId === requestId
        && item.conversationId === view.owner)
      if (!selected || decidingExtensionDeploy.has(requestId)) return
      setDecidingExtensionDeploy(current => new Set(current).add(requestId))
      void call({ method: "extension_deploy_decision", conversationId: view.owner, requestId, allow })
        .then(() => setPendingExtensionDeploy(current => current.filter(item => item.requestId !== requestId)))
        .catch(cause => { report(cause); setDecidingExtensionDeploy(current => {
          const next = new Set(current); next.delete(requestId); return next
        }) })
    }}
    onWorkspaceAccessDecision={(requestId, allow) => {
      const selected = pendingWorkspaceAccess.find(item => item.requestId === requestId
        && item.conversationId === view.owner)
      if (!selected || decidingWorkspaceAccess.has(requestId)) return
      setDecidingWorkspaceAccess(current => new Set(current).add(requestId))
      void call({ method: "workspace_access_decision", conversationId: view.owner, requestId, allow })
        .then(() => setPendingWorkspaceAccess(current => current.filter(item => item.requestId !== requestId)))
        .catch(cause => { report(cause); setDecidingWorkspaceAccess(current => {
          const next = new Set(current); next.delete(requestId); return next
        }) })
    }}
    // Model/reasoning stay local to this composer until Send. Opening another
    // conversation restores its durable selection via the read-only open request.
    onPermissionSelectionChange={(field, value) => {
      const owner = view.owner
      const previous = accessWrites.current.get(owner)
      const write = (previous ?? Promise.resolve()).catch(() => undefined)
        .then(async () => {
          const saved = await call({ method: "set_permission", conversationId: owner, field, value })
          if (saved !== true) throw error("set_permission", "Chat Workspace did not confirm saved permission")
          return undefined
        })
      accessWrites.current.set(owner, write)
      void write.catch(report).finally(() => {
        if (accessWrites.current.get(owner) === write) accessWrites.current.delete(owner)
      })
    }} listDirectory={typeof desktop.listExplorerDirectory === "function"
      ? listReadonlyDirectory : undefined}
    resolveFileIcon={resolveVscodeIconsTreeIcon}
    readonlyDirectoryChange={readonlyDirectoryChange?.viewId === view.viewId ? readonlyDirectoryChange : undefined}
    readOnlyFolders={restoredReadOnlyFolders ?? []} onReadOnlyFoldersChange={paths => {
      const owner = view.owner
      const viewId = view.viewId
      const previousPaths = restoredReadOnlyFolders ?? []
      setOpenedReadOnlyFolders({ viewId, paths })
      const previous = accessWrites.current.get(owner)
      const pending = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const saved = await call({ method: "set_read_only_folders", conversationId: owner, paths })
        if (!Array.isArray(saved) || !saved.every(path => typeof path === "string"))
          throw error("set_read_only_folders", "Desktop did not confirm saved read-only directories")
        if (ui.current()?.viewId === viewId) setOpenedReadOnlyFolders(current =>
          current?.viewId === viewId && current.paths === paths ? { viewId, paths: saved } : current)
        return undefined
      })
      accessWrites.current.set(owner, pending)
      void pending.finally(() => {
        if (accessWrites.current.get(owner) === pending) accessWrites.current.delete(owner)
      }).catch(() => undefined)
      return pending.catch(cause => {
        setOpenedReadOnlyFolders(current => current?.viewId === viewId && current.paths === paths
          ? { viewId, paths: previousPaths } : current)
        throw cause
      })
    }} requestBuffer={{ push: page => {
      const current = ui.current()
      const settleRejected = () => {
        if (!current || ui.current() !== current) return
        // Every failed/dropped RPC settles the same requestId. A stale view
        // cannot unlock or mutate another conversation's history window.
        current.buffer.batch([], page.direction,
          { requestId: page.requestId, hasMore: true, rejected: true })
      }
      if (!current || current.owner !== view.owner || current.viewId !== view.viewId) {
        view.buffer.batch([], page.direction,
          { requestId: page.requestId, hasMore: true, rejected: true })
        return
      }
      const finishPage = beginHistoryPage.current(current)
      void call({ method: "page", conversationId: current.owner, viewId: current.viewId, page })
        .then(value => {
          if (ui.current() !== current) return
          const change = pageRpcChange<ChatRenderBufferChange>(value, page)
          if (!change) { settleRejected(); return }
          // The actual page comes back in this HTTP response, not a separate
          // SSE event. Validate and apply exactly once through the existing
          // client render path, which preserves row IDs and anchor capture.
          ui.receive({ type: "render", conversationId: current.owner, viewId: current.viewId, change })
        })
        .catch(cause => { settleRejected(); report(cause) })
        .finally(finishPage)
    } }} workspacePath={conversations.find(item => item.id === view.owner)?.repositoryPath}
    onOpenRepository={path => {
      void desktop.openRepository(path).then(result => {
        if (result.error) report(result.error)
        return undefined
      }).catch(report)
    }}
    composerItems={composerItems} errorBanner={banner}
    persistenceWarning={persistenceWarning ? { pending: persistenceWarning.pending } : null}
    copyText={copyText} mountOverviewAction={mountOverview}
    scrollMode="tui" streamAnimation="flowtoken-fade"/> : newChat && secondary
    ? <ChatContainer loadContainer={loadChatContainer} selectionCore={selectionCore}
        key={newChat.intentId} composerSelectionKey={newChat.intentId} renderBuffer={newChat.buffer}
        conversationTitle={t("composer.newConversation")} showHeader={false}
        composerItems={composerItems} workspacePath={newChat.repositoryPath}
        inputBuffer={{ push: (input, prepared) => submitNewChat(newChat, input, prepared) }}
        onReady={onNativeReady} onLoadError={report} errorBanner={banner}
        recoveredSend={newChatRecovery} canSend={!newChat.pending}
        connectedMcpServers={connectedMcpServers} onAddPanelOpen={refreshMcp}
        onPermissionSelectionChange={(field, value) => { newChat.permissions[field] = value }}
        onAccessSelectionChange={value => { newChat.permissions.access = value }}
        onHostLoopbackSelectionChange={value => { newChat.permissions.host_loopback = value }}
        uploadImage={desktop.uploadImage ? async (file, progress) => {
          const id = "staged-" + crypto.randomUUID()
          newChat.images.set(id, { file, url: URL.createObjectURL(file) })
          progress(file.size, file.size)
          return { id, mime: file.type, size: file.size }
        } : undefined}
        imageUrl={id => newChat.images.get(id)?.url ?? ""}
        onImageError={(_message, cause) => report(cause)} copyText={copyText}
        scrollMode="tui" streamAnimation="flowtoken-fade"/>
    : <ChatContainerSkeleton showHeader={!secondary && !externalHeader}/>
  const headerTitle = conversations.find(item => item.id === view?.owner)?.title ?? t("composer.newConversation")
  useWorkspaceHeaderProjection(externalHeader && !!bootstrap && navigationReady && (!!view || !!newChat),
    view?.owner ?? null, headerTitle, "home", report, splitCapability ? (workspaceControl?.visible === false ? 0 : 280) : undefined)
  const navigationSelection = useSyncExternalStore(ui.navigation.subscribe, ui.navigation.snapshot, ui.navigation.snapshot)
  const [splitCollapsed, setSplitCollapsed] = useState<string[]>()
  useNavigationProjectionOwner(splitCapability, {
    ready: !!bootstrap, visible: workspaceControl?.visible ?? true, visibilityRevision: workspaceControl?.revision, locale, textAppearance,
    selection: navigationSelection, collapsed: splitCollapsed ?? bootstrap?.collapsedRepositories ?? [],
    canOpenInSidebar: !!window.desktopNative?.pages,
    repositories: navigationItems.flatMap(item => item.kind === "repository" ? [{ path: item.path, name: item.name,
      conversations: item.conversations.map(row => ({ id: row.id, title: row.title,
        vendor: conversations.find(conversation => conversation.id === row.id)?.chat_vendor?.extension_id,
        outside: !!row.opensOutsidePrimary, running: ui.activity.isBusy(row.id) })) }] : []),
  }, async action => {
    try {
      if (!bootstrap) throw error("navigation_action", "Workspace navigation is not ready")
      if (action.kind === "navigate") {
        const request = action.request
        if (!request || !["add_repo", "new_conversation", "create_conversation", "rename_conversation", "delete_conversation",
          "copy_conversation_title", "copy_conversation_database_path", "open_conversation_in_sidebar", "select_conversation"].includes(request.type))
          throw error("navigation_action", "Unknown navigation request")
        await navigate(request)
      } else if (action.kind === "collapse" && Array.isArray(action.paths) && action.paths.every(path => typeof path === "string")) {
        await call({ method: "set_collapsed_repositories", paths: action.paths })
        setSplitCollapsed(action.paths)
      } else throw error("navigation_action", "Unknown navigation action")
    } catch (cause) { report(cause); throw cause }
  }, workspaceControl?.committed)
  const headerNewChat = useRef<() => Promise<void>>(async () => {})
  headerNewChat.current = async () => {
    const selected = catalogRef.current.find(item => item.id === view?.owner)
    const path = selected?.repositoryPath ?? newChat?.repositoryPath
    if (!path || newChat?.pending) return
    await rememberNewChat(path)
  }
  useLayoutEffect(() => {
    if (!externalHeader) return
    return window.desktopNative?.setHeaderActions?.({ newChat: () => headerNewChat.current() })
  }, [externalHeader])
  useLayoutEffect(() => {
    if (!externalHeader) return
    let current: HTMLElement | null = null
    let dispose: (() => void) | undefined
    const mount = () => {
      const next = document.querySelector<HTMLElement>(".hh-chat-layout > .hh-chat-pane .hh-chat-container")
      if (current === next) return
      dispose?.(); current = next
      dispose = next ? mountWorkspaceOverviewPanel(next) : undefined
    }
    const observer = new MutationObserver(mount)
    observer.observe(document.getElementById("root") ?? document.body, { subtree: true, childList: true })
    mount()
    return () => { observer.disconnect(); dispose?.() }
  }, [externalHeader])
  if (!bootstrap && startupError) return <div className="hh-loading-error" role="alert">
    <p>{startupError}</p><ErrorBanner banner={banner} copyText={copyText}/>
  </div>
  if (secondary) return <div className="hh-ui hh-sidebar-chat"><LoadingRegion fallback={<ChatContainerSkeleton showHeader={false}/>}
    onError={report}>{chat}</LoadingRegion></div>
  const WorkspaceLayout = splitCapability ? ChatOnlyLayout : ConversationSplitLayout
  return <div className="desktop-content">
  <div className="desktop-chat-layer">
  <LoadingRegion fallback={splitCapability ? <ChatContainerSkeleton showHeader={false}/> : <DesktopSkeleton/>} onError={cause => report(normalize_error(cause,
    { source: "ui", operation: "load_region" }))}>
    <NavigationReady onReady={onNavigationReady}>
    <WorkspaceLayout onLayoutStateChange={window.desktopNative?.setLayoutState} navigationLoading={!bootstrap} navigation={{ items: navigationItems, state: primaryNavigationState, activity: ui.activity,
    canOpenInSidebar: !!window.desktopNative?.pages,
    brandLogoSrc: "./homegrowth_harness.svg",
     initiallyCollapsedRepositories: bootstrap?.collapsedRepositories ?? [],
     onCollapsedRepositoriesChange: paths => { void call({ method: "set_collapsed_repositories", paths }).catch(report) },
    requestBuffer: { push: request => request.type === "delete_conversation" || request.type === "rename_conversation"
      || request.type === "copy_conversation_database_path" ? navigate(request)
      : navigate(request).catch(report) } }}
    rightPanel={rightPanel ?? undefined} extensionRailOpen={extensionRailOpen}
    topbarSlotId={topbarSlotId}
    hostSlots={panelSlots ? { rail: panelSlots.rail, navigation: panelSlots.navigation,
      chat: panelSlots.chat, application: panelSlots.application } : undefined}
    onWorkspaceFrameChange={window.desktopNative?.setWorkspaceFrame}
    navigationVisibility={workspaceControl?.visible}
    hideNavigationToggle={!!workspaceControl}
    onNavigationVisibilityCommitted={splitCapability ? undefined : workspaceControl?.committed}>
    {/* One viewport owns the shared render buffer; each view resets paging and scroll state. */}
    {independent && view ? chat : view || primaryDraft ? <NativePrimaryChatShell
      title={conversations.find(item => item.id === view?.owner)?.title ?? t("composer.newConversation")}
      newChatLabel={t("nav.newChat")}
      newChatIcon={<Icon name="square-pen" size={18}/>}
      onNewConversation={() => {
        const selected = conversations.find(item => item.id === view?.owner)
        if (selected) void navigate({ type: "new_conversation", repositoryPath: selected.repositoryPath }).catch(report)
        else if (primaryDraft) void rememberNewChat(primaryDraft.repositoryPath).catch(report)
      }}
      mountOverviewAction={mountOverview}
      slotId={`hh-native-primary-content-${primaryDraft?.intentId ?? view?.viewId}`}/> : newChat
      ? <ChatContainer loadContainer={loadChatContainer} selectionCore={selectionCore}
          key={newChat.intentId} renderBuffer={newChat.buffer} conversationTitle={t("composer.newConversation")}
          showHeader={!externalHeader} hostOverviewAnchor={!!mountOverview} mountOverviewAction={mountOverview}
          composerItems={composerItems} workspacePath={newChat.repositoryPath}
          inputBuffer={{ push: (input, prepared) => submitNewChat(newChat, input, prepared) }}
          onReady={() => setReadyView(newChat.intentId)} onLoadError={report}
          recoveredSend={newChatRecovery} canSend={!newChat.pending}
          connectedMcpServers={connectedMcpServers} onAddPanelOpen={refreshMcp}
          onPermissionSelectionChange={(field, value) => { newChat.permissions[field] = value }}
          onAccessSelectionChange={value => { newChat.permissions.access = value }}
          onHostLoopbackSelectionChange={value => { newChat.permissions.host_loopback = value }}
          uploadImage={desktop.uploadImage ? async (file, progress) => {
            const id = "staged-" + crypto.randomUUID()
            newChat.images.set(id, { file, url: URL.createObjectURL(file) })
            progress(file.size, file.size)
            return { id, mime: file.type, size: file.size }
          } : undefined}
          imageUrl={id => newChat.images.get(id)?.url ?? ""}
          onImageError={(_message, cause) => report(cause)}
          copyText={copyText}
          onNewConversation={() => { if (!newChat.pending) void rememberNewChat(newChat.repositoryPath).catch(report) }}/>
      : <ChatContainerSkeleton showHeader={!externalHeader}/>}
  </WorkspaceLayout>
  </NavigationReady>
  </LoadingRegion>
  </div>
  </div>
}
/** Application composition only: the Host remains the sole tab owner. */
function WorkspacePages({ topbarSlotId, panelSlots, onInitialFrame, desktop,
  independent = false, controlCapability, splitCapability }: {
  topbarSlotId: string; panelSlots?: HostWorkspaceSlots
  onInitialFrame(): void; desktop: ChatWorkspaceTransport
  independent?: boolean; controlCapability?: string; splitCapability?: string
}) {
  const workspaceControl = useWorkspaceNavigationControl(controlCapability)
  const [recoveredSends, setRecoveredSends] = useState<UiWorkspacePageState["recoveredSends"]>({})
  const [sendOwner] = useState(() => createUiSendOwner(window.localStorage, input =>
    setRecoveredSends(previous => ({ ...previous, [input.conversationId]: {
      revision: (previous[input.conversationId]?.revision ?? 0) + 1, input,
    } })), error, createChatSendOwner))
  const [pages, setPages] = useState<Map<number, HostPageCommand>>(new Map())
  // Chat Workspace sidebar tabs can also display a conversation belonging to
  // Codex/Antigravity. Preserve the actual catalog association: a Host tab
  // title/icon is not evidence of which vendor owns a conversation.
  const [sidebarVendors, setSidebarVendors] = useState<Map<string, VendorExtensionId>>(new Map())
  type InlineView = { conversation: Conversation; surface: VendorConversationSurface }
  const inlineViews = useRef(new Map<string, InlineView>())
  const [inlineSnapshot, setInlineSnapshot] = useState<InlineView[]>([])
  // Host commands update these refs before React commits. Hidden tabs count too;
  // rapid open/select/close intents must not see a stale render snapshot.
  const mountedPages = useRef(new Map<number, HostPageCommand>())
  const primaryConversation = useRef<{ id: string; title: string } | null>(null)
  const locale = useLocale().locale
  const currentLocale = useRef(locale)
  currentLocale.current = locale
  const [pageBanner] = useState(createErrorBanner)
  const report = useCallback((cause: unknown) => {
    const original = normalize_error(cause, { source: "chat_workspace", operation: "sidebar_page" })
    pageBanner.show(original.message, JSON.stringify(original, null, 2), "error")
  }, [pageBanner])
  useEffect(() => () => pageBanner.dispose(), [pageBanner])
  const shared: UiWorkspacePageState = {
    recoveredSends, setRecoveredSends, sendOwner, report,
    claimPrimary(conversation) {
      if ([...mountedPages.current.values()].some(page => page.pageId === conversation.id)
        || [...inlineViews.current.values()].some(view => view.conversation.id === conversation.id))
        throw placementConflict(conversation, "sidebar", currentLocale.current)
      primaryConversation.current = { id: conversation.id, title: conversation.title }
    },
    openSidebar(conversation) {
      if ([...inlineViews.current.values()].some(view => view.conversation.id === conversation.id))
        throw error("open_sidebar", "Conversation is already open inline in its extension panel")
      if (primaryConversation.current?.id === conversation.id)
        throw placementConflict(conversation, "primary", currentLocale.current)
      if (!window.desktopNative?.pages) throw error("open_sidebar", "Sidebar target is unavailable")
      // Some navigation callers pass only {id,title}. In that case retain
      // the vendor association already learned from the authoritative catalog;
      // lack of a property is NOT proof that this is an ordinary conversation.
      if ("chat_vendor" in conversation) {
        const association = conversation.chat_vendor
        const vendor = object(association) && typeof association.extension_id === "string"
          ? vendorExtensionId(association.extension_id) : undefined
        setSidebarVendors(previous => {
          if (previous.get(conversation.id) === vendor) return previous
          const next = new Map(previous)
          if (vendor) next.set(conversation.id, vendor)
          else next.delete(conversation.id)
          return next
        })
      }
      window.desktopNative.pages.open("chat-workspace", { id: conversation.id, title: conversation.title })
    },
  }
  useEffect(() => window.desktopNative?.pages?.register("chat-workspace", command => {
    if (command.action === "close") mountedPages.current.delete(command.tabKey)
    else {
      // Also validate Host-origin activation before mounting any chat content.
      // Host owns opaque tabs only; the application rejects the conflicting page.
      if (primaryConversation.current?.id === command.pageId) {
        report(placementConflict(primaryConversation.current, "primary", currentLocale.current))
        window.desktopNative.pages?.close("chat-workspace", command.pageId)
        return
      }
      if ([...inlineViews.current.values()].some(view => view.conversation.id === command.pageId)) {
        report(error("open_sidebar", "Conversation is already open inline in its extension panel"))
        window.desktopNative.pages?.close("chat-workspace", command.pageId)
        return
      }
      mountedPages.current.set(command.tabKey, command)
    }
    setPages(new Map(mountedPages.current))
  }), [])
  useEffect(() => window.desktopNative?.vendorConversations?.register?.({
    async open(conversation, surface) {
      if (surface.extensionId !== conversation.chat_vendor?.extension_id || !document.getElementById(surface.slotId))
        throw error("vendor_inline", "Host-granted inline outlet does not match the conversation")
      if (primaryConversation.current?.id === conversation.id)
        throw placementConflict(conversation, "primary", currentLocale.current)
      if ([...mountedPages.current.values()].some(page => page.pageId === conversation.id)
        || [...inlineViews.current].some(([id, view]) => id !== surface.surfaceId && view.conversation.id === conversation.id))
        throw placementConflict(conversation, "sidebar", currentLocale.current)
      // Replace content in this existing extension surface, never open a Host tab.
      inlineViews.current.set(surface.surfaceId, { conversation, surface: { ...surface } })
      setInlineSnapshot([...inlineViews.current.values()])
    },
    close(surfaceId, conversationId) {
      const view = inlineViews.current.get(surfaceId)
      if (!view || conversationId && view.conversation.id !== conversationId) return
      inlineViews.current.delete(surfaceId)
      setInlineSnapshot([...inlineViews.current.values()])
    },
  }), [])
  // Keep terminal ownership and recovery alive even when the submitting page is gone.
  useEffect(() => desktop.subscribe(event => {
    if (event.type === "activity" && event.activity.status !== "running")
      sendOwner.terminal(event.activity.conversationId, event.activity.sendId,
        event.activity.status, event.activity.retractUserMessage === true)
  }), [desktop, sendOwner])
  useEffect(() => desktop.subscribe(event => {
    if (event.type !== "catalog") return
    const ids = new Set(event.conversations.map(item => item.id))
    setSidebarVendors(previous => {
      const next = new Map<string, VendorExtensionId>()
      for (const conversation of event.conversations) {
        const vendor = vendorExtensionId(conversation.chat_vendor?.extension_id)
        if (vendor) next.set(conversation.id, vendor)
      }
      return next.size === previous.size
        && [...next].every(([id, owner]) => previous.get(id) === owner) ? previous : next
    })
    for (const page of pages.values()) if (!ids.has(page.pageId))
      window.desktopNative?.pages?.close("chat-workspace", page.pageId)
    for (const [id, view] of inlineViews.current) if (!ids.has(view.conversation.id)) inlineViews.current.delete(id)
    setInlineSnapshot([...inlineViews.current.values()])
  }), [desktop, pages])
  return <>
    <App topbarSlotId={topbarSlotId} panelSlots={panelSlots} independent={independent}
      splitCapability={splitCapability}
      workspaceControl={controlCapability ? workspaceControl : undefined}
      onInitialFrame={onInitialFrame} desktop={desktop} shared={shared}/>
    <div className="hh-chat-workspace-error-region">
      <ErrorBanner banner={pageBanner} copyText={copyText}/>
    </div>
    {inlineSnapshot.map(({ conversation, surface }) => {
      const outlet = document.getElementById(surface.slotId)
      return outlet ? <NativeChatPanel key={`${surface.surfaceId}:${conversation.id}`}
        request={{ surfaceId: `hh-chat-vendor:${conversation.id}:${surface.surfaceId}`,
          slotId: surface.slotId, conversationId: conversation.id, kind: "vendor" }} onFailure={report}/> : null
    })}
    {[...pages].map(([key, page]) => {
      const outlet = document.getElementById(page.slotId)
      if (!outlet) return null
      return <NativeChatPanel key={key}
        request={{ surfaceId: `hh-chat-sidebar:${page.pageId}:${key}`,
          slotId: page.slotId, conversationId: page.pageId, kind: "sidebar",
          ...(sidebarVendors.get(page.pageId)
            ? { vendorExtensionId: sidebarVendors.get(page.pageId) } : {}) }} onFailure={report}/>
    })}
  </>
}
/** A child WebContentsView mounts only the conversation viewport. Its own
 * render buffer subscribes to the existing Chat Workspace backend; Host owns
 * the native geometry, while the parent Chat Workspace still owns navigation. */
function IsolatedSurfaceViewport({ context, desktop, registerRelease }: {
  context: ChatSurfaceContext; desktop: ChatWorkspaceTransport
  registerRelease(release: () => Promise<void>): void
}) {
  const [recoveredSends, setRecoveredSends] = useState<UiWorkspacePageState["recoveredSends"]>({})
  const [sendOwner] = useState(() => createUiSendOwner(window.localStorage, input =>
    setRecoveredSends(previous => ({ ...previous, [input.conversationId]: {
      revision: (previous[input.conversationId]?.revision ?? 0) + 1, input,
    } })), error, createChatSendOwner))
  const [banner] = useState(createErrorBanner)
  const report = useCallback((cause: unknown) => {
    const original = normalize_error(cause, { source: "chat_workspace", operation: "native_chat_surface" })
    banner.show(original.message, JSON.stringify(original, null, 2), "error")
  }, [banner])
  useEffect(() => {
    const port = window.hhChatSurface
    if (!port) return
    return installNativeChatUI(port.onUI, port.uiAction, report)
  }, [report])
  const reportedReady = useRef(false)
  const mountedViewport = useRef<HTMLDivElement>(null)
  const notifyReady = useCallback(() => {
    if (reportedReady.current) return
    reportedReady.current = true
    void window.hhChatSurface?.ready?.().catch(report)
  }, [report])
  // Electron's ready handshake reports that the isolated React viewport has
  // actually committed, NOT that backend bootstrap/history/model metadata have
  // finished loading. Those can legitimately take longer than the Host's
  // bounded 15s guest-mount deadline. App already renders its normal skeleton
  // while it waits; delaying this signal would cause Host to tear down a
  // perfectly healthy guest and incorrectly fall back to the shared renderer.
  // Child App's later onChatReady remains a harmless idempotent confirmation.
  useEffect(() => {
    if (hasCommittedIsolatedSurface(mountedViewport.current)) notifyReady()
  }, [notifyReady])
  const shared: UiWorkspacePageState = {
    recoveredSends, setRecoveredSends, sendOwner, report,
    claimPrimary() { throw error("native_chat_surface", "Child cannot claim a primary conversation") },
    openSidebar() { throw error("native_chat_surface", "Child navigation must be routed through Host") },
  }
  useEffect(() => () => banner.dispose(), [banner])
  return <div className="hh-native-isolated-viewport" ref={mountedViewport}>
    <App topbarSlotId="" onInitialFrame={() => {}} desktop={desktop} shared={shared}
      secondaryConversationId={context.conversationId} activation={context}
      onNativeReady={notifyReady} onNativeRelease={registerRelease} inline/>
    <div className="hh-chat-workspace-error-region">
      <ErrorBanner banner={banner} copyText={copyText}/>
    </div>
  </div>
}


window.hhChatWorkspaceRuntime = {
  mount(frame, context, ready) {
    const element = frame.querySelector("#hh-chat-plugin-root")
    if (!element) throw error("mount_workspace", "Workspace React root is missing")
    const previous = window.desktop
    const transport = createDesktopTransport(context.assetBase,
      { error, object, isError: is_hh_error, normalizeError: normalize_error })
    window.desktop = transport
    const root = createRoot(element)
    const slots = context.slotIds
    const panelSlots = ["rail", "navigation", "chat", "application", "applicationNavigation",
      "applicationMain", "applicationOverlay"].every(key => typeof slots[key] === "string")
      ? slots as HostWorkspaceSlots : undefined
    if (context.runtimeId === "hh-host-workspace-content" && !panelSlots)
      throw error("mount_workspace", "Host did not grant all workspace panel outlets")
    root.render(<WorkspacePages topbarSlotId={slots.topbar!} panelSlots={panelSlots}
      onInitialFrame={ready} desktop={transport}/>)
    return () => {
      root.unmount()
      if (window.desktop === transport) {
        if (previous) window.desktop = previous
        else Reflect.deleteProperty(window, "desktop")
      }
    }
  },
}

// Workspace Frontend is a complete document: no Host slots, DOM portals
// across processes, or nested primary native viewport. It uses the same
// application, SDKs, view IDs, history and send owners as Desktop.
const frontendQuery = new URLSearchParams(window.location.search)
if (frontendQuery.get("hh_workspace_frontend") === "1") {
  try {
    const outlet = document.getElementById("root")
    if (!outlet) throw error("workspace_frontend", "Frontend mount root is missing")
    const embedded = frontendQuery.get("embedded") === "1"
    const capability = frontendQuery.get("cap") ?? undefined
    if (embedded && !capability) throw error("workspace_frontend", "Frontend control capability is missing")
    document.documentElement.dataset.hhWorkspaceFrontend = "true"
    const root = createRoot(outlet)
    const navigationDocument = location.pathname === "/navigation.html"
    const chatDocument = location.pathname === "/chat-container.html"
    if ((navigationDocument || chatDocument) && !capability) throw error("workspace_frontend", "Split surface capability missing")
    if (navigationDocument) {
      document.documentElement.dataset.hhWorkspaceSurface = "navigation"
      root.render(<WorkspaceNavigationView capability={capability!} vendorIcon={id => <VendorIcon extensionId={id}/>}/>)
    } else {
    if (chatDocument) document.documentElement.dataset.hhWorkspaceSurface = "chat"
    const transport = createDesktopTransport(window.location.href,
      { error, object, isError: is_hh_error, normalizeError: normalize_error })
    window.desktop = transport
    root.render(<WorkspacePages topbarSlotId="" onInitialFrame={() => {}}
      desktop={transport} independent
      controlCapability={embedded ? capability : undefined} splitCapability={chatDocument ? capability : undefined}/>)
    }
    window.addEventListener("pagehide", () => root.unmount(), { once: true })
  } catch (cause) {
    document.documentElement.dataset.desktopStartupError = "true"
    const outlet = document.getElementById("root")
    if (outlet) { outlet.setAttribute("role", "alert"); outlet.textContent = JSON.stringify(normalize_error(cause, { source: "workspace_frontend", operation: "mount" }), null, 2) }
  }
}

// The Host creates this document with an opaque token and a scoped preload.
// A URL parameter only selects the boot path; preload supplies identity after
// Host has validated the grant. No data is trusted from the query string.
if (new URLSearchParams(window.location.search).has("hh_chat_surface")) {
  void (async () => {
    if (!window.hhChatSurface?.context || !window.desktopNative?.copyText
      || !window.desktopNative?.openRepository || !window.desktopNative?.chooseRepository)
      throw error("native_chat_surface", "Native child bridge is unavailable")
    const context = await window.hhChatSurface.context()
    if (!context || typeof context.surfaceId !== "string" || !context.surfaceId
      || typeof context.slotId !== "string" || !context.slotId
      || typeof context.conversationId !== "string"
      || (!context.conversationId && (context.kind !== "primary"
        || typeof context.draftRepositoryPath !== "string" || !context.draftRepositoryPath))
      || !["primary", "sidebar", "vendor"].includes(context.kind))
      throw error("native_chat_surface", "Host supplied an invalid child surface grant")
    const outlet = document.getElementById("root")
    if (!outlet) throw error("native_chat_surface", "Child conversation root is unavailable")
    document.documentElement.dataset.hhChatIsolated = "true"
    document.documentElement.dataset.hhChatIsolatedKind = context.kind
    // Native WebContentsView paints above Host DOM. Original Host Overview
    // remains its sole controller; its presentation is mirrored inside the
    // existing child, preserving the full-width scrollbar and Demo B renderer.
    const stopOverviewReserve = installNativeOverviewReserve(context.kind,
      window.hhChatSurface.onOverviewReserve, document.documentElement)
    const stopOverviewMirror = installNativeOverviewMirror(context.kind,
      window.hhChatSurface.onOverviewPresentation, window.hhChatSurface.overviewAction)
    const previous = window.desktop
    const transport = createDesktopTransport(window.location.href,
      { error, object, isError: is_hh_error, normalizeError: normalize_error })
    window.desktop = transport
    const root = createRoot(outlet)
    let releaseView = async () => {}
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      stopOverviewReserve()
      stopOverviewMirror()
      root.unmount()
      if (window.desktop === transport) {
        if (previous) window.desktop = previous
        else Reflect.deleteProperty(window, "desktop")
      }
    }
    root.render(<IsolatedSurfaceViewport context={context} desktop={transport}
      registerRelease={release => { releaseView = release }}/>)
    window.hhChatSurface.onBeforeClose?.(async () => {
      try { await releaseView() } finally { dispose() }
    })
    window.addEventListener("pagehide", () => {
      dispose()
    }, { once: true })
  })().catch(cause => {
    const original = normalize_error(cause, { source: "chat_workspace", operation: "native_chat_surface" })
    const outlet = document.getElementById("root")
    if (outlet) {
      outlet.setAttribute("role", "alert")
      outlet.style.cssText = "padding:20px;overflow:auto;white-space:pre-wrap;color:#eee;background:#171717"
      outlet.textContent = JSON.stringify(original, null, 2)
    }
  })
}
