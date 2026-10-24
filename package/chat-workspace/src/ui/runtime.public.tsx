import { lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { createDesktopTransport } from "./transport.js"
import { LazyChatContainer as ChatContainer } from "../presentation/chat_container/lazy.public.js"
import { ChatContainerSkeleton, DesktopSkeleton } from "../presentation/chat_container/skeleton.public.js"
import { LoadingRegion } from "../presentation/chat_container/loading_region.js"
import { createChatActivityBuffer } from "../presentation/chat_container/buffers.js"
import { createErrorBanner, ErrorBanner } from "../presentation/error_banner/banner.public.js"
import { menuItems } from "../presentation/chat_container/menu_data.js"
import { filesystemPermissionOptions, hostLoopbackPermissionOptions } from "../presentation/chat_container/permission_options.js"
import type { ConversationNavigationItem, ConversationNavigationRequest } from "../presentation/navigation/navigation.public.js"
import type { ChatInput } from "../presentation/chat_container/types.js"
import { error, object, type ActiveModelSelection, type Bootstrap, type Conversation, type DesktopNavigationLocation,
  type DesktopBridge, type DesktopRequest, type DesktopResync, type HostEvent,
  type FilesystemMode, type WorkspaceAccessApproval, type ExtensionDeployApproval, type PersistenceIssue,
  type QueuedUserMessage } from "../../../desktop_protocol/src/protocol.public.js"
import { createDesktopUiState } from "./state.js"
import { createResyncController } from "./resync_controller.js"
import { McpWorkspace, type McpWorkspaceRequest } from "../presentation/panel_mcp/workspace.public.js"
import type { McpServer } from "../../../desktop_protocol/src/protocol.public.js"
// oxlint-disable-next-line import/no-unassigned-import -- application viewport stylesheet
import "./styles.css"

declare global { interface Window { desktop: DesktopBridge } }
const ConversationSplitLayout = lazy(() => import("../presentation/navigation/split_layout.public.js")
  .then(module => ({ default: module.ConversationSplitLayout })))
function NavigationReady({ children, onReady }: { children: ReactNode; onReady: () => void }) {
  useEffect(onReady, [onReady])
  return children
}
function isBootstrap(value: unknown): value is Bootstrap {
  return object(value) && Array.isArray(value.conversations) && Array.isArray(value.models)
    && Array.isArray(value.accessOptions) && typeof value.selectedId === "string"
    && typeof value.activeModelId === "string" && Array.isArray(value.activeSends)
}
function isActiveModel(value: unknown): value is ActiveModelSelection {
  return object(value) && typeof value.model_id === "string" && !!value.model_id
    && (value.reasoning_effort === undefined || typeof value.reasoning_effort === "string")
}
function isResync(value: unknown): value is DesktopResync {
  return object(value) && typeof value.conversationId === "string" && typeof value.viewId === "string"
    && typeof value.atTail === "boolean" && Array.isArray(value.rows)
    && Array.isArray(value.activities) && typeof value.status === "string"
    && Array.isArray(value.conversations)
}
function isDraftQueue(value: unknown, owner: string): value is QueuedUserMessage[] {
  return Array.isArray(value) && value.every(item => object(item) && item.type === "send"
    && typeof item.id === "string" && !!item.id && item.conversationId === owner
    && typeof item.text === "string" && object(item.items)
    && (item.status === "queued" || item.status === "submitting")
    && (item.images === undefined || Array.isArray(item.images)))
}
async function copyText(text: string) {
  const result: unknown = await window.desktop.copyText(text)
  if (!object(result)) throw error("clipboard", "Clipboard returned an invalid result")
  if (result.error) throw result.error
  if (result.value !== true) throw error("clipboard", "Clipboard did not confirm copy")
}
function App({ topbarSlotId, onInitialFrame }: { topbarSlotId: string; onInitialFrame(): void }) {
  const [ui] = useState(createDesktopUiState)
  const [banner] = useState(createErrorBanner)
  const [activity] = useState(createChatActivityBuffer)
  useSyncExternalStore(ui.activity.subscribe, ui.activity.revision, ui.activity.revision)
  const usage = ui.contextUsage
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [view, setView] = useState<ReturnType<typeof ui.open> | null>(null)
  const [openedModel, setOpenedModel] = useState<{ viewId: string; selection: ActiveModelSelection } | null>(null)
  const [openedAccess, setOpenedAccess] = useState<{ viewId: string; id: string } | null>(null)
  const [openedFilesystem, setOpenedFilesystem] = useState<{ viewId: string; mode: FilesystemMode } | null>(null)
  const [openedHostLoopback, setOpenedHostLoopback] = useState<{ viewId: string; enabled: boolean } | null>(null)
  const [pendingWorkspaceAccess, setPendingWorkspaceAccess] = useState<WorkspaceAccessApproval[]>([])
  const [pendingExtensionDeploy, setPendingExtensionDeploy] = useState<ExtensionDeployApproval[]>([])
  const [draftQueues, setDraftQueues] = useState<Record<string, QueuedUserMessage[]>>({})
  const draftRevisions = useRef(new Map<string, number>())
  const [persistenceWarning, setPersistenceWarning] = useState<PersistenceIssue | null>(null)
  const persistenceEventsSeen = useRef(new Set<string>())
  const [decidingWorkspaceAccess, setDecidingWorkspaceAccess] = useState<Set<string>>(() => new Set())
  const [decidingExtensionDeploy, setDecidingExtensionDeploy] = useState<Set<string>>(() => new Set())
  const accessWrites = useRef(new Map<string, Promise<void>>())
  const [loading, setLoading] = useState<{ viewId: string; historyReady: boolean } | null>(null)
  const [navigationReady, setNavigationReady] = useState(false)
  const [readyView, setReadyView] = useState<string | null>(null)
  const [startupError, setStartupError] = useState("")
  const [mcpOpen, setMcpOpen] = useState(false)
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
  const onChatReady = useCallback(() => { if (view) setReadyView(view.viewId) }, [view?.viewId])
  const waitingForView = !!view && loading?.viewId === view.viewId
    && !loading.historyReady
  const startupReady = !!bootstrap && !!view && navigationReady && readyView === view.viewId
    && openedModel?.viewId === view.viewId
    && loading?.viewId === view.viewId && loading.historyReady
  useEffect(() => { document.documentElement.dataset.desktopShellReady = "true"; onInitialFrame() }, [])
  useEffect(() => {
    document.documentElement.dataset.desktopStartupError = String(!!startupError)
    document.documentElement.dataset.desktopReady = String(startupReady && !startupError)
  }, [startupError, startupReady])
  const call = async (request: DesktopRequest) => {
    const result = await window.desktop.request(request)
    if (result.error) { banner.show(result.error.message, JSON.stringify(result.error, null, 2), "error"); throw result.error }
    return result.value
  }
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
  const report = (cause: unknown) => { banner.show(object(cause) && typeof cause.message === "string"
    ? cause.message : "Desktop request failed", JSON.stringify(cause, null, 2), "error") }
  const toggleExtensionRail = () => {
    if (extensionRailOpen) {
      // Hide the Host allocation synchronously before any extension cleanup.
      // React will reconcile this same state after the click returns.
      window.desktopNative?.setLayoutState({ panel: "closed", rail: false })
      setRightPanel(null)
      window.dispatchEvent(new Event("hh:extension-collapse"))
    } else {
      window.dispatchEvent(new Event("hh:extension-expand"))
    }
    setExtensionRailOpen(!extensionRailOpen)
  }
  useEffect(() => {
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
  const open = async (conversation: Conversation, recordHistory = true) => {
    setStartupError("")
    setOpenedAccess(null)
    setOpenedFilesystem(null)
    setOpenedHostLoopback(null)
    const next = ui.open(conversation.id, `${++sequence.current}:${crypto.randomUUID()}`)
    setPersistenceWarning(ui.persistenceIssue(conversation.id))
    ui.navigation.open(conversation.id, conversation.repositoryPath)
    window.desktopNative?.activeRepository({
      conversationId: conversation.id, repositoryPath: conversation.repositoryPath,
    })
    activity.set(ui.activity.isRunning(conversation.id) ? "Đang gọi mô hình" : ""); setView(next)
    setLoading({ viewId: next.viewId, historyReady: false })
    try {
      const restored = await call({ method: "open", conversationId: conversation.id, viewId: next.viewId })
      if (!isActiveModel(restored)) throw error("open", "Desktop did not restore the conversation model")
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
      if (ui.current()?.viewId === next.viewId) {
        window.desktopNative?.extensionConversation(conversation.id)
        if (recordHistory) window.desktopNative.navigationVisit({ view: "home", conversationId: conversation.id })
      }
      void refreshDrafts(conversation.id).catch(report)
    } finally {
      // A slower, older open must never clear the loading state of a newer view.
      setLoading(current => current?.viewId === next.viewId ? { ...current, historyReady: true } : current)
    }
  }
  useEffect(() => {
    let live = true
    let initialView: string | undefined
    const receive = (event: HostEvent) => {
      ui.receive(event)
      if (event.type === "draft_queue") {
        try { acceptDrafts(event.conversationId, event.drafts) } catch (cause) { report(cause) }
      }
      if (event.type === "image_send_rejected" && ui.current()?.owner === event.conversationId)
        banner.show(event.message, event.message, "error")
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
      if (event.type === "catalog") setConversations(event.conversations)
      if (event.type === "model_catalog" && event.revision > modelRevision.current) {
        modelRevision.current = event.revision
        setBootstrap(current => current ? { ...current, models: event.models } : current)
        // An extension registration updates the menu without changing the
        // currently selected model or remounting the active ChatContainer.
      }
      if (event.type === "mcp_catalog") { try { acceptMcp(event) } catch (cause) { report(cause) } }
      if (event.type === "error") report(event.error)
      if (event.type === "status" && ui.current()?.owner === event.conversationId) activity.set(event.text)
    }
    const resync = createResyncController({
      current: () => ui.current(),
      async request(conversationId, viewId) {
        const value = await call({ method: "resync", conversationId, viewId })
        if (value === null) return null
        if (!isResync(value)) throw error("resync", "Invalid Chat Workspace catch-up snapshot")
        return value
      },
      apply(snapshot, changes) {
        if (!ui.resync(snapshot, changes)) return
        void refreshDrafts(snapshot.conversationId).catch(report)
        if (!changes.catalog) setConversations(previous => previous.length === snapshot.conversations.length
          && previous.every((item, index) => item.id === snapshot.conversations[index]?.id
            && item.title === snapshot.conversations[index]?.title
            && item.repositoryPath === snapshot.conversations[index]?.repositoryPath)
          ? previous : snapshot.conversations)
        if (!changes.status) activity.set(snapshot.status || (ui.activity.isRunning(snapshot.conversationId) ? "Đang gọi mô hình" : ""))
        setPersistenceWarning(ui.persistenceIssue(snapshot.conversationId))
      },
      receive,
      report,
    })
    const stop = window.desktop.subscribe(resync.receive)
    // Reconcile approval prompts after a lost-focus/resubscribe gap. The
    // ordinary transcript resync contains rendered rows but not outstanding
    // decisions, so restore the latter independently from Host ownership.
    let approvalRevision = 0
    const refreshApprovals = async () => {
      const revision = ++approvalRevision
      try {
        const value = await call({ method: "workspace_access_pending" })
        if (!live || revision !== approvalRevision) return
        if (!Array.isArray(value) || !value.every(item => object(item)
          && typeof item.requestId === "string" && typeof item.conversationId === "string"
          && typeof item.sendId === "string" && typeof item.toolCallId === "string"
          && typeof item.path === "string"))
          throw error("workspace_access_pending", "Desktop returned invalid pending approvals")
        setPendingWorkspaceAccess(value as WorkspaceAccessApproval[])
        const deployments = await call({ method: "extension_deploy_pending" })
        if (!live || revision !== approvalRevision) return
        if (!Array.isArray(deployments) || !deployments.every(item => object(item)
          && typeof item.requestId === "string" && typeof item.conversationId === "string"
          && typeof item.sendId === "string" && typeof item.toolCallId === "string"
          && typeof item.extensionId === "string" && typeof item.install === "boolean"))
          throw error("extension_deploy_pending", "Desktop returned invalid pending deploy approvals")
        setPendingExtensionDeploy(deployments as ExtensionDeployApproval[])
      } catch (cause) { if (live && revision === approvalRevision) report(cause) }
    }
    const onFocus = () => {
      resync.resync(); void refreshApprovals()
      const active = ui.current()
      if (active) void refreshDrafts(active.owner).catch(report)
    }
    const onVisible = () => { if (document.visibilityState === "visible") onFocus() }
    window.addEventListener("focus", onFocus)
    window.addEventListener("pageshow", onFocus)
    document.addEventListener("visibilitychange", onVisible)
    void call({ method: "bootstrap" }).then(async value => {
      if (!live) return undefined
      if (!isBootstrap(value)) throw error("bootstrap", "Desktop returned invalid menu data")
      modelRevision.current = Math.max(modelRevision.current, value.modelCatalogRevision ?? 0)
      setBootstrap(value); setConversations(value.conversations)
      for (const { conversationId, issue } of value.persistenceIssues ?? []) {
        if (!persistenceEventsSeen.current.has(conversationId)) ui.receive({ type: "persistence", conversationId, issue })
      }
      setPendingWorkspaceAccess(value.pendingWorkspaceAccess)
      setPendingExtensionDeploy(value.pendingExtensionDeploy ?? [])
      for (const event of value.activeSends) ui.activity.observe(event)
      const model = value.models.find(item => item.model_id === value.activeModelId)
      ui.setDefaultContextLimit(model?.context_limit ?? 0)
      const selected = value.conversations.find(item => item.id === value.selectedId)
      if (!selected) throw error("bootstrap", "Initial conversation is missing")
      const opening = open(selected)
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
      live = false; ++approvalRevision; resync.dispose(); stop(); banner.dispose()
      window.removeEventListener("focus", onFocus)
      window.removeEventListener("pageshow", onFocus)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])
  const navigationItems = useMemo<ConversationNavigationItem[]>(() => {
    const groups = new Map<string, Conversation[]>()
    for (const conversation of conversations) {
      const group = groups.get(conversation.repositoryPath) ?? []
      group.push(conversation); groups.set(conversation.repositoryPath, group)
    }
    return [...groups].map(([path, group]) => ({ kind: "repository", path,
      name: path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path,
      conversations: group.map(item => ({ kind: "conversation", id: item.id, title: item.title })) }))
  }, [conversations])
  const navigate = async (request: ConversationNavigationRequest) => {
    if (request.type === "select_conversation") {
      const selected = conversations.find(item => item.id === request.conversationId)
      if (selected) await open(selected)
      return
    }
    if (request.type === "rename_conversation") {
      const result = await call({ method: "rename_conversation", conversationId: request.conversationId, title: request.title })
      if (!object(result) || result.renamedId !== request.conversationId || typeof result.title !== "string"
        || !Array.isArray(result.conversations))
        throw error("rename_conversation", "Desktop did not confirm conversation rename")
      setConversations(result.conversations as Conversation[])
      return
    }
    if (request.type === "copy_conversation_title") {
      const conversation = conversations.find(item => item.id === request.conversationId)
      if (!conversation) throw error("copy_conversation_title", "Conversation no longer exists")
      await copyText(conversation.title)
      return
    }
    if (request.type === "delete_conversation") {
      const deleted = conversations.find(item => item.id === request.conversationId)
      const result = await call({ method: "delete_conversation", conversationId: request.conversationId })
      if (!object(result) || result.deletedId !== request.conversationId || !Array.isArray(result.conversations))
        throw error("delete_conversation", "Desktop did not confirm conversation deletion")
      const remaining = result.conversations as Conversation[]
      setConversations(remaining)
      const wasCurrent = ui.current()?.owner === request.conversationId
      ui.forget(request.conversationId)
      setDraftQueues(current => {
        const next = { ...current }; delete next[request.conversationId]; return next
      })
      window.desktopNative.navigationForgetConversation(request.conversationId)
      if (wasCurrent) {
        setView(null); setOpenedModel(null); setOpenedAccess(null); setOpenedHostLoopback(null); setLoading(null)
        activity.set(""); setMcpOpen(false); setRightPanel(null)
        const next = remaining.find(item => item.id === result.selectedId) ?? remaining[0]
        // Deletion is already committed. A subsequent open/create failure must
        // not make the confirmation dialog claim that deletion failed.
        if (next) void open(next).catch(report)
        else if (deleted) void (async () => {
          const created = await call({ method: "create", repositoryPath: deleted.repositoryPath })
          if (!object(created) || typeof created.id !== "string" || typeof created.repositoryPath !== "string")
            throw error("create", "Invalid conversation response")
          if (!ui.current()) await open({ id: created.id, repositoryPath: created.repositoryPath,
            title: "Cuộc trò chuyện mới" })
        })().catch(report)
      }
      return
    }
    const path = request.type === "add_repo" ? await window.desktop.chooseRepository()
      : request.repositoryPath ?? ui.navigation.snapshot().repositoryPath
    if (!path) return
    const created = await call({ method: "create", repositoryPath: path })
    if (!object(created) || typeof created.id !== "string" || typeof created.repositoryPath !== "string") throw error("create", "Invalid conversation response")
    await open({ id: created.id, repositoryPath: created.repositoryPath, title: "Cuộc trò chuyện mới" })
  }
  const send = (input: ChatInput) => {
    const current = ui.current()
    if (!current || input.conversationId !== current.owner) return false
    if (input.text.trim() === "/cancel") {
      void call({ method: "cancel", conversationId: input.conversationId }).catch(report)
      return true
    }
    if (ui.activity.isRunning(current.owner)) {
      // A running Session owns incoming user turns. The renderer only requests
      // a backend draft; confirmation/native proof decides when a bubble exists.
      return (async () => {
        try {
          await accessWrites.current.get(current.owner)
          await call({ method: "queue_draft", input })
          return true
        } catch (cause) { report(cause); return false }
      })()
    }
    // Start bottom status with the complete local Send; sidebar activity still
    // waits for the Host's running event.
    activity.set("Đang gọi mô hình")
    if (input.images?.length) {
      // Upload has already decoded every display image. Publish the complete
      // bubble before Host/DB/SSE round trips, retaining drafts on rejection.
      const retract = ui.optimistic(current.owner, input)
      const rejected = () => {
        retract()
        if (ui.current()?.viewId === current.viewId && !ui.activity.isRunning(current.owner)) activity.set("")
      }
      return (async () => {
        try {
          await accessWrites.current.get(current.owner)
          await call({ method: "open", conversationId: current.owner, viewId: current.viewId })
          const outcome = await call({ method: "send", input })
          const accepted = object(outcome) && outcome.accepted === true
          if (!accepted) rejected()
          return accepted
        } catch (cause) { rejected(); report(cause); return false }
      })()
    }
    // Append synchronously, before IPC/Hub, permission locking or DB work.
    ui.optimistic(current.owner, input)
    void (async () => {
      await accessWrites.current.get(current.owner)
      // Reopen the latest history window while UI retains the optimistic row.
      // No provisional identity, duplicate bubble or DOM replacement.
      await call({ method: "open", conversationId: current.owner, viewId: current.viewId })
      await call({ method: "send", input })
    })().catch(cause => {
      // If Send failed before Host started a Session, avoid leaving the
      // optimistic "Đang gọi mô hình" status stuck indefinitely.
      if (ui.current()?.viewId === current.viewId && !ui.activity.isRunning(current.owner))
        activity.set("")
      report(cause)
    })
    return true
  }
  const openMcp = (recordHistory = true) => {
    if (mcpOpen) return
    setMcpOpen(true)
    const active = ui.current()
    if (recordHistory && active)
      window.desktopNative.navigationVisit({ view: "mcp", conversationId: active.owner })
    // MCP is a temporary overlay. The underlying Home view stays mounted.
    // The catalog is Host-owned, not tied to the MCP page's DOM lifetime.
    if (mcpServers === undefined) void call({ method: "mcp_list" }).then(acceptMcp)
      .catch(cause => { setMcpServers(current => current ?? []); report(cause) })
  }
  const requestMcp = (request: McpWorkspaceRequest) => {
    if (request.type === "dismiss_mcp") return
    const operation = request.type === "create_mcp"
      ? { method: "mcp_create" as const, server: request }
      : { method: "mcp_connect" as const, mcpId: request.mcpId, connected: request.connected }
    void call(operation).then(acceptMcp).catch(report)
  }
  const leaveMcp = () => {
    setMcpOpen(false)
    const active = ui.current()
    if (active) window.desktopNative.navigationVisit({ view: "home", conversationId: active.owner })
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
    if (location.view === "mcp") openMcp(false)
    else setMcpOpen(false)
  }
  useEffect(() => window.desktopNative.setNavigationHandler(
    location => navigateTo.current(location)), [])
  const restoredSelection = view && openedModel?.viewId === view.viewId ? openedModel.selection : null
  const restoredPermission = view && openedAccess?.viewId === view.viewId ? openedAccess.id : null
  const restoredFilesystem = view && openedFilesystem?.viewId === view.viewId
    ? openedFilesystem.mode : null
  const restoredHostLoopback = view && openedHostLoopback?.viewId === view.viewId
    ? openedHostLoopback.enabled : null
  const mcpView = mcpOpen ? { name: "mcp" as const, onHome: leaveMcp, content: <>
    <McpWorkspace servers={mcpServers} requestBuffer={{ push: requestMcp }}/>
    <ErrorBanner banner={banner} copyText={copyText}/>
  </> } : undefined
  const presentedModels = useMemo(() => bootstrap?.models.map(model => restoredSelection && model.model_id === restoredSelection.model_id
      ? { ...model, ...(restoredSelection.reasoning_effort === undefined
        ? {} : { reasoning_effort: restoredSelection.reasoning_effort }) } : model) ?? [],
    [bootstrap?.models, restoredSelection?.model_id, restoredSelection?.reasoning_effort])
  const composerItems = useMemo(() => bootstrap ? [
    ...menuItems({ models: presentedModels,
      activeModelId: restoredSelection?.model_id ?? bootstrap.activeModelId, contextUsageBuffer: usage }),
    { id: "filesystem_mode", label: "Tệp", placement: "permission" as const,
      selectedIndex: Math.max(0, filesystemPermissionOptions.findIndex(choice =>
        choice.value === (restoredFilesystem ?? "workspace_rw_deny"))),
      options: filesystemPermissionOptions },
    { id: "access", label: "Mạng", placement: "permission" as const,
      selectedIndex: Math.max(0, bootstrap.accessOptions.findIndex(item => item.id === restoredPermission)),
      options: bootstrap.accessOptions.map(item => item.network_access === "none"
         ? { label: "Tắt", description: "Không cho phép các công cụ kết nối Internet.", value: item.id, icon: "globe-off" as const }
         : { label: "Cho phép", description: "Cho phép các công cụ kết nối Internet.", value: item.id, icon: "globe" as const }) },
    { id: "host_loopback", label: "Máy cục bộ", placement: "permission" as const,
      selectedIndex: restoredHostLoopback === true ? 1 : 0,
      options: hostLoopbackPermissionOptions },
  ] : [], [bootstrap, usage, presentedModels, restoredSelection?.model_id,
    restoredPermission, restoredFilesystem, restoredHostLoopback])
  if (!bootstrap && startupError) return <div className="hh-loading-error" role="alert">
    <p>{startupError}</p><ErrorBanner banner={banner} copyText={copyText}/>
  </div>
  return <div className="desktop-content" data-mcp-open={mcpOpen}>
  <div className="desktop-chat-layer">
  <LoadingRegion fallback={<DesktopSkeleton/>} onError={report}>
    <NavigationReady onReady={onNavigationReady}>
    <ConversationSplitLayout navigationLoading={!bootstrap} applicationView={mcpView} navigation={{ items: navigationItems, state: ui.navigation, activity: ui.activity,
    brandLogoSrc: "./homegrowth_harness.svg", onOpenMcp: () => openMcp(),
    requestBuffer: { push: request => request.type === "delete_conversation" || request.type === "rename_conversation" ? navigate(request)
      : navigate(request).catch(report) } }}
    rightPanel={rightPanel ?? undefined} extensionRailOpen={extensionRailOpen} topbarSlotId={topbarSlotId}>
    {/* One viewport owns the shared render buffer; each view resets paging and scroll state. */}
    {view ? <ChatContainer key={view.viewId} renderBuffer={view.buffer} conversationId={view.owner}
    onExtensionRailToggle={toggleExtensionRail} extensionRailOpen={extensionRailOpen}
    conversationTitle={conversations.find(item => item.id === view.owner)?.title ?? "Cuộc trò chuyện mới"}
    transcriptLoading={waitingForView} composerLoading={!restoredSelection || restoredPermission === null
      || restoredFilesystem === null || restoredHostLoopback === null}
    onReady={onChatReady} onLoadError={report}
    composerSelectionKey={restoredSelection && restoredPermission !== null && restoredFilesystem !== null
      && restoredHostLoopback !== null ? "restored" : "pending"}
    inputBuffer={{ push: send }} queuedDrafts={{
      drafts: draftQueues[view.owner] ?? [],
      onRemove: async draftId => {
        try { await call({ method: "remove_draft", conversationId: view.owner, draftId }) }
        catch (cause) { report(cause) }
      },
      onConfirm: async draftId => {
        try { await call({ method: "confirm_draft", conversationId: view.owner, draftId }) }
        catch (cause) { report(cause) }
      },
    }} canSend={!!restoredSelection && restoredPermission !== null
      && restoredFilesystem !== null && restoredHostLoopback !== null}
    canCancel={ui.activity.isRunning(view.owner)}
    uploadImage={window.desktop.uploadImage
      ? (file, onProgress) => window.desktop.uploadImage!(view.owner, file, onProgress) : undefined}
    imageUrl={window.desktop.imageUrl ? id => window.desktop.imageUrl!(view.owner, id) : undefined}
    onImageError={message => banner.show(message, message, "error")}
    activeSession={ui.activity.running(view.owner)}
    pendingWorkspaceAccess={pendingWorkspaceAccess.filter(item => item.conversationId === view.owner
      && !decidingWorkspaceAccess.has(item.requestId))}
    pendingExtensionDeploy={pendingExtensionDeploy.filter(item => item.conversationId === view.owner
      && !decidingExtensionDeploy.has(item.requestId))}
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
    onModelSelectionChange={selection => {
      void call({ method: "set_model", conversationId: view.owner, selection }).catch(report)
    }} onAccessSelectionChange={access => {
      if (access === "workspace_rw_deny" || access === "workspace_rw_ask"
        || access === "workspace_rw_auto" || access === "workspace_ro_ask") {
        void call({ method: "set_filesystem_mode", conversationId: view.owner, mode: access })
          .catch(report)
        return
      }
      const owner = view.owner
      const previous = accessWrites.current.get(owner)
      const write = (previous ?? Promise.resolve()).catch(() => undefined)
        .then(async () => {
          const saved = await call({ method: "set_access", conversationId: owner, access })
          if (saved !== true) throw error("set_access", "Desktop did not confirm saved repository permission")
        })
      accessWrites.current.set(owner, write)
      void write.catch(report).finally(() => {
        if (accessWrites.current.get(owner) === write) accessWrites.current.delete(owner)
      })
    }} onHostLoopbackSelectionChange={enabled => {
      const owner = view.owner
      const previous = accessWrites.current.get(owner)
      const write = (previous ?? Promise.resolve()).catch(() => undefined)
        .then(async () => {
          const saved = await call({ method: "set_host_loopback", conversationId: owner, enabled })
          if (saved !== true) throw error("set_host_loopback", "Desktop did not confirm localhost permission")
        })
      accessWrites.current.set(owner, write)
      void write.catch(report).finally(() => {
        if (accessWrites.current.get(owner) === write) accessWrites.current.delete(owner)
      })
    }} requestBuffer={{ push: page => {
      const current = ui.current()
      if (current) {
        const settleRejected = () => {
          if (ui.current() !== current) return
          // A dropped or failed request must release the UI's in-flight latch;
          // it must never be queued or advance the history cursor.
          current.buffer.batch([], page.direction,
            { requestId: page.requestId, hasMore: true, rejected: true })
        }
        void call({ method: "page", conversationId: current.owner, viewId: current.viewId, page })
          .then(result => { if (result === false) settleRejected() })
          .catch(cause => { settleRejected(); report(cause) })
      }
    } }} workspacePath={conversations.find(item => item.id === view.owner)?.repositoryPath}
    onOpenRepository={path => {
      void window.desktop.openRepository(path).then(result => {
        if (result.error) report(result.error)
      }).catch(report)
    }}
    activityBuffer={activity} composerItems={composerItems} errorBanner={banner}
    persistenceWarning={persistenceWarning ? { pending: persistenceWarning.pending } : null}
    copyText={copyText}
    scrollMode="tui" streamAnimation="flowtoken-fade"/> : <ChatContainerSkeleton/>}
  </ConversationSplitLayout>
  </NavigationReady>
  </LoadingRegion>
  </div>
  </div>
}
window.hhChatWorkspaceRuntime = {
  mount(frame, context, ready) {
    const element = frame.querySelector("#hh-chat-plugin-root")
    if (!element) throw error("mount_workspace", "Workspace React root is missing")
    const previous = window.desktop
    const transport = createDesktopTransport(context.assetBase)
    window.desktop = transport
    const root = createRoot(element)
    root.render(<App topbarSlotId={context.slotIds.topbar!} onInitialFrame={ready}/>)
    return () => {
      root.unmount()
      if (window.desktop === transport) {
        if (previous) window.desktop = previous
        else Reflect.deleteProperty(window, "desktop")
      }
    }
  },
}
