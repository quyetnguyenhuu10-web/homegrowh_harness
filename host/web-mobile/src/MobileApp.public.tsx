import { StrictMode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { createRoot } from "react-dom/client"
import { ConversationNavigation, createConversationNavigationState, Icon } from "@hh/chat-ui-react"
import { LazyChatContainer as ChatContainer } from "@hh/chat-ui-react/lazy"
import type { ChatContainerOptions } from "@hh/chat-ui-react/types"
import type { ChatComposerItem, ChatInputBuffer, ChatRenderItem, ConversationNavigationItem,
  ConversationNavigationRequest, ConversationNavigationRequestBuffer } from "@hh/chat-ui-react"
import { menuItems } from "@hh/chat-ui-react/menu-data"
import { filesystemPermissionOptions, hostLoopbackPermissionOptions } from "@hh/chat-ui-react/permissions"
import { createChatClientState } from "@hh/chat-client/state"
import { createChatSendOwner } from "@hh/chat-client/send"
import { createResyncController } from "@hh/chat-client/resync"
import { createHistoryReadiness } from "@hh/chat-client"
import type { ClientRenderBuffer, RecoverableSend } from "@hh/chat-client/types"
import { createChatRenderBuffer, createChatContextUsageBuffer } from "@hh/chat-presentation-core/buffers"
import { createConversationActivityState } from "@hh/chat-presentation-core/activity"
import { error, isRenderItem, object } from "@hh/desktop-protocol"
import type { Bootstrap, ChatPageRequest, ChatRenderBufferChange, Conversation, FilesystemMode,
  DesktopRequest, DesktopResync, HostEvent, Model, ActiveModelSelection,
  QueuedUserMessage, ConfirmedUserMessage } from "@hh/desktop-protocol/types"
import * as selection from "@hh/composer-selection-core"
import { createRemoteTransport, remoteApiBase } from "./MobileApp.remote_transport.support_public.js"
import "./styles.css"

// On a LAN HTTP origin, iOS Safari may not expose crypto.randomUUID; the
// existing SDK requires UUIDs for send IDs and viewport ownership.
if (typeof crypto !== "undefined" && typeof crypto.randomUUID !== "function") {
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = ((bytes[6] ?? 0) & 15) | 64
    bytes[8] = ((bytes[8] ?? 0) & 63) | 128
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
  } })
}

const logo = "./vendor-icons/harness.svg"
// Resolve from the actual HTML document, not a Vite-emitted JS/CSS chunk.
// Both /<token>/index.html and /<token>/mobile/index.html must load the
// original vendor logo from their OWN bearer-protected asset directory.
const codexMaskUrl = new URL("vendor-icons/codex.svg", document.baseURI).href
const codexMaskStyle = {
  maskImage: `url("${codexMaskUrl}")`,
  WebkitMaskImage: `url("${codexMaskUrl}")`,
}
// The original Chat Workspace composes the independently published SDK
// container and composer lazily. Do not wrap them in a second custom header.
const loadChatContainer = async () => {
  const [container, composer] = await Promise.all([
    import("@hh/chat-ui-react/container"),
    import("@hh/chat-ui-react/composer"),
  ])
  return { ChatContainer: (options: Omit<ChatContainerOptions, "composerComponent">) =>
    <container.ChatContainer {...options} composerComponent={composer.ChatComposer}/> }
}
const vendorIcon = (extensionId?: string) => <span className="hh-vendor-navigation-icon"
  aria-label={extensionId === "codex-gateway" ? "Codex" : extensionId === "antigravity" ? "Antigravity" : "Harness"}>
  {extensionId === "codex-gateway"
    // <img> loads currentColor SVGs with the browser's default black, not the
    // Navigation SDK text color. A CSS alpha mask inherits the active theme.
    ? <span className="hh-vendor-codex-mark" aria-hidden="true"
      style={codexMaskStyle}/>
    : <img src={extensionId === "antigravity" ? "./vendor-icons/antigravity.svg" : logo} alt=""/>}
</span>
const selectionCore = {
  ...selection,
  validateComposerItems: (items: readonly ChatComposerItem[]) =>
    selection.validateComposerItems(items, { allowEmptyModels: true }),
}

function createClient() {
  return createChatClientState({
    navigation: createConversationNavigationState(),
    activity: createConversationActivityState(),
    contextUsage: createChatContextUsageBuffer({ used: null, limit: 0 }),
    isRow: isRenderItem,
    error,
    // The original Chat Workspace viewport mounts two 120-row pages.
    maxRenderRows: 240,
    createRenderBuffer: () => {
      const buffer = createChatRenderBuffer<ChatRenderItem>([])
      return buffer as typeof buffer & ClientRenderBuffer
    },
  })
}

type View = NonNullable<ReturnType<ReturnType<typeof createClient>["current"]>>
type Restored = {
  viewId: string; model: ActiveModelSelection; access: string; filesystem: string;
  loopback: boolean; folders: string[]
}

async function copyText(text: string): Promise<void> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return } }
  catch { /* LAN HTTP may disallow the Clipboard API. */ }
  const area = document.createElement("textarea")
  area.value = text
  area.style.position = "fixed"
  area.style.left = "-9999px"
  document.body.append(area); area.focus(); area.select()
  try { if (!document.execCommand("copy")) throw Error("Không thể sao chép trên trình duyệt này") }
  finally { area.remove() }
}

type NewChatVendor = "harness" | "codex-gateway" | "antigravity"

export function MobileApp() {
  const [ui] = useState(createClient)
  // Identical history readiness handshake to the original Workspace runtime.
  // HTTP open and the first authoritative SSE page are independent receipts.
  const [historyReadiness] = useState(createHistoryReadiness)
  const [transport] = useState(() => createRemoteTransport(
    remoteApiBase(new URL(window.location.href), window.__HH_REMOTE_API_BASE__)))
  const [sendRuntime] = useState(() => {
    const recovered: RecoverableSend[] = []
    const sendOwner = createChatSendOwner(window.localStorage, input => recovered.push(input),
      { storageKey: "hh.remote.unsettled." + window.location.pathname })
    return { sendOwner, recovered }
  })
  const { sendOwner } = sendRuntime
  const [recoveredSends, setRecoveredSends] = useState<Record<string, { revision: number; input: RecoverableSend }>>(
    () => Object.fromEntries(sendRuntime.recovered.map(input => [input.conversationId, {
      revision: 1, input,
    }])))
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [models, setModels] = useState<Model[]>([])
  const [view, setView] = useState<View | null>(null)
  const [restored, setRestored] = useState<Restored | null>(null)
  const [loading, setLoading] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const drawerSwipeStart = useRef<{ x: number; y: number } | null>(null)
  const edgeSwipeStart = useRef<{ x: number; y: number } | null>(null)
  const [repoPromptOpen, setRepoPromptOpen] = useState(false)
  const [repoPath, setRepoPath] = useState("")
  const [newChatOpen, setNewChatOpen] = useState(false)
  const [newChatRepository, setNewChatRepository] = useState("")
  const [newChatVendor, setNewChatVendor] = useState<NewChatVendor>("harness")
  const [newChatBusy, setNewChatBusy] = useState(false)
  const [newChatError, setNewChatError] = useState("")
  const [failure, setFailure] = useState("")
  const [draftQueues, setDraftQueues] = useState<Record<string, QueuedUserMessage[]>>({})
  const [confirmedDrafts, setConfirmedDrafts] = useState<Record<string, ConfirmedUserMessage[]>>({})
  const [workspaceApprovals, setWorkspaceApprovals] = useState<Bootstrap["pendingWorkspaceAccess"]>([])
  const [terminalApprovals, setTerminalApprovals] = useState<NonNullable<Bootstrap["pendingTerminalUnsandboxed"]>>([])
  const [connectedMcp, setConnectedMcp] = useState<Array<{ serverId: string; name: string }>>([])
  const current = useRef<View | null>(null)
  const pendingWrites = useRef(new Map<string, Promise<unknown>>())
  const sequence = useRef(0)
  const resync = useRef<() => void>(() => undefined)
  useSyncExternalStore(ui.activity.subscribe, ui.activity.revision, ui.activity.revision)

  const report = useCallback((cause: unknown) => {
    setFailure(object(cause) && typeof cause.message === "string" ? cause.message : String(cause))
  }, [])
  const call = useCallback(<T,>(request: DesktopRequest) => transport.request<T>(request), [transport])

  const openConversation = useCallback(async (conversation: Conversation) => {
    // All providers share one headless client, render buffer owner and SDK
    // ChatContainer. Switching vendor never opens a separate extension UI.
    setDrawerOpen(false)
    if (current.current?.owner === conversation.id) {
      return
    }
    const previous = current.current
    const next = ui.open(conversation.id, `remote-mobile:${++sequence.current}:${crypto.randomUUID()}`)
    historyReadiness.begin(next.viewId)
    current.current = next
    ui.navigation.open(conversation.id, conversation.repositoryPath)
    setView(next); setRestored(null); setLoading(true); setFailure("")
    if (previous) void call({ method: "release_view", conversationId: previous.owner,
      viewId: previous.viewId }).catch(report)
    try {
      // Independent secondary view: never steal the desktop primary viewport.
      const model = await call<ActiveModelSelection>({ method: "open", conversationId: conversation.id,
        viewId: next.viewId, secondary: true })
      // Only request catch-up if the original history render was not received.
      if (historyReadiness.waitingFor(next.viewId)) resync.current()
      const [access, filesystem, loopback, folders] = await Promise.all([
        call<string>({ method: "get_access", conversationId: conversation.id }),
        call<string>({ method: "get_filesystem_mode", conversationId: conversation.id }),
        call<boolean>({ method: "get_host_loopback", conversationId: conversation.id }),
        call<string[]>({ method: "get_read_only_folders", conversationId: conversation.id }),
      ])
      if (current.current?.viewId !== next.viewId) return
      setRestored({ viewId: next.viewId, model, access, filesystem, loopback,
        folders: Array.isArray(folders) ? folders : [] })
    } catch (cause) {
      if (current.current?.viewId === next.viewId) { setLoading(false); report(cause) }
    }
  }, [ui, call, report, historyReadiness])

  useEffect(() => {
    let active = true
    const stream = createResyncController<HostEvent, DesktopResync>({
      current: () => current.current,
      request: transport.resync,
      apply(snapshot, changes) {
        if (!active || !ui.resync(snapshot, changes)) return
        setConversations(snapshot.conversations)
        if (historyReadiness.acceptResync(snapshot.viewId)) setLoading(false)
        for (const item of snapshot.activities) if (item.status !== "running")
          sendOwner.terminal(item.conversationId, item.sendId, item.status,
            item.retractUserMessage === true)
      },
      receive(event) {
        if (!active) return
        if (event.type === "render" || event.type === "activity"
          || event.type === "context_usage" || event.type === "persistence") ui.receive(event)
        if (event.type === "render" && current.current?.owner === event.conversationId
          && current.current.viewId === event.viewId
          && historyReadiness.acceptRender(event.viewId, event.change))
          setLoading(false)
        if (event.type === "activity" && event.activity.status !== "running")
          sendOwner.terminal(event.activity.conversationId, event.activity.sendId,
            event.activity.status, event.activity.retractUserMessage === true)
        if (event.type === "activity" && event.activity.status !== "running")
          setRecoveredSends(previous => previous[event.activity.conversationId]?.input.id
            === event.activity.sendId
            ? Object.fromEntries(Object.entries(previous).filter(([id]) =>
              id !== event.activity.conversationId)) : previous)
        if (event.type === "catalog") setConversations(event.conversations)
        if (event.type === "model_catalog") setModels(event.models)
        if (event.type === "mcp_catalog") setConnectedMcp(event.servers.filter(server =>
          server.connected).map(server => ({ serverId: server.id, name: server.name })))
        if (event.type === "draft_queue") setDraftQueues(previous => ({
          ...previous, [event.conversationId]: event.drafts,
        }))
        if (event.type === "draft_confirmed") setConfirmedDrafts(previous => ({
          ...previous, [event.conversationId]: [...(previous[event.conversationId] ?? []), event.draft],
        }))
        if (event.type === "workspace_access_requested")
          setWorkspaceApprovals(previous => [...previous.filter(item =>
            item.requestId !== event.approval.requestId), event.approval])
        if (event.type === "workspace_access_resolved")
          setWorkspaceApprovals(previous => previous.filter(item => item.requestId !== event.requestId))
        if (event.type === "terminal_unsandboxed_requested")
          setTerminalApprovals(previous => [...previous.filter(item =>
            item.requestId !== event.approval.requestId), event.approval])
        if (event.type === "terminal_unsandboxed_resolved")
          setTerminalApprovals(previous => previous.filter(item => item.requestId !== event.requestId))
        if (event.type === "error") report(event.error)
      },
      report,
    })
    resync.current = stream.resync
    const unsubscribe = transport.subscribe(stream.receive)
    void call<Bootstrap>({ method: "bootstrap" }).then(async value => {
      if (!active) return
      if (!Array.isArray(value.conversations) || !Array.isArray(value.models))
        throw Error("PC không trả danh sách hội thoại/model hợp lệ")
      setBootstrap(value); setConversations(value.conversations); setModels(value.models)
      setWorkspaceApprovals(value.pendingWorkspaceAccess ?? [])
      setTerminalApprovals(value.pendingTerminalUnsandboxed ?? [])
      const model = value.models.find(item => item.model_id === value.activeModelId)
      ui.setDefaultContextLimit(model?.context_limit ?? 0)
      for (const send of value.activeSends) ui.activity.observe(send)
      const selected = value.conversations.find(item => item.id === value.selectedId)
        ?? value.conversations.find(item => !item.chat_vendor) ?? value.conversations[0]
      if (selected) await openConversation(selected)
      void call<{ servers: Array<{ id: string; name: string; connected: boolean }> }>({
        method: "mcp_list",
      }).then(result => {
        if (active && Array.isArray(result.servers)) setConnectedMcp(result.servers.filter(item =>
          item.connected).map(item => ({ serverId: item.id, name: item.name })))
      }).catch(cause => { if (active) report(cause) })
    }).catch(cause => { if (active) report(cause) })
    const focus = () => stream.resync()
    window.addEventListener("focus", focus); window.addEventListener("pageshow", focus)
    return () => {
      active = false
      window.removeEventListener("focus", focus); window.removeEventListener("pageshow", focus)
      unsubscribe(); stream.dispose()
      resync.current = () => undefined
      const opened = current.current
      current.current = null
      if (opened) void call({ method: "release_view", conversationId: opened.owner,
        viewId: opened.viewId }).catch(() => undefined)
    }
  }, [ui, transport, call, openConversation, report, sendOwner, historyReadiness])

  const selected = conversations.find(item => item.id === view?.owner)
  const running = view ? ui.activity.running(view.owner) : null
  const modelOptions = useMemo(() => models.filter(model =>
    !selected?.chat_vendor || model.extension_id === selected.chat_vendor.extension_id)
    .map(model => model.model_id === restored?.model.model_id && restored.model.reasoning_effort
      ? { ...model, reasoning_effort: restored.model.reasoning_effort } : model),
  [models, selected?.chat_vendor?.extension_id, restored?.model])
  const modelAvailable = modelOptions.some(model => model.model_id === restored?.model.model_id
    && (!restored.model.reasoning_effort
      || model.reasoning_efforts.includes(restored.model.reasoning_effort)))
  const composerItems = useMemo<readonly ChatComposerItem[]>(() => [
    ...menuItems({ models: modelOptions,
      activeModelId: restored?.model.model_id ?? bootstrap?.activeModelId ?? "",
      contextUsageBuffer: ui.contextUsage }),
    { id: "filesystem_mode", label: "Quyền tệp", placement: "permission",
      selectedIndex: Math.max(0, filesystemPermissionOptions.findIndex(item =>
        item.value === restored?.filesystem)), options: filesystemPermissionOptions },
    { id: "access", label: "Quyền mạng", placement: "permission",
      selectedIndex: Math.max(0, (bootstrap?.accessOptions ?? []).findIndex(item =>
        item.id === restored?.access)),
      options: (bootstrap?.accessOptions ?? []).map(item => ({
        value: item.id, label: item.network_access === "none" ? "Tắt" : "Cho phép",
      })) },
    { id: "host_loopback", label: "Mạng cục bộ", placement: "permission",
      selectedIndex: restored?.loopback ? 1 : 0, options: hostLoopbackPermissionOptions },
  ], [modelOptions, restored, bootstrap, ui.contextUsage])
  const writeSetting = (request: DesktopRequest) => {
    if (!view) return
    const owner = view.owner
    const previous = pendingWrites.current.get(owner)
    const next = (previous ?? Promise.resolve()).catch(() => undefined).then(() => call(request))
    pendingWrites.current.set(owner, next)
    void next.catch(report).finally(() => {
      if (pendingWrites.current.get(owner) === next) pendingWrites.current.delete(owner)
    })
  }
  const inputBuffer: ChatInputBuffer = {
    push: input => sendOwner.dispatch(input, {
      current: () => ui.current(),
      running: owner => ui.activity.running(owner),
      isRunning: owner => ui.activity.isRunning(owner),
      optimistic: (owner, candidate) => {
        const rollbackActivity = ui.activity.beginPending(owner, candidate.id)
        const rollbackRow = ui.optimistic(owner, candidate)
        return () => { rollbackActivity(); rollbackRow() }
      },
      optimisticCancel: (owner, sendId) => ui.optimisticCancel(owner, sendId),
      // Chat Client's Send owner refreshes the view before every Send. The
      // remote adapter must keep that refresh secondary as well; an ordinary
      // open would replace the PC's primary Chat Workspace selection.
      request: request => request.method === "open"
        ? call({ ...request, secondary: true }) : call(request),
      waitAccess: owner => pendingWrites.current.get(owner)?.then(() => undefined),
      status: () => {}, clearStatus: () => {},
      onNewSend: owner => setRecoveredSends(previous => previous[owner]
        ? Object.fromEntries(Object.entries(previous).filter(([id]) => id !== owner)) : previous),
      report,
    }),
  }

  const createConversation = async (path: string) => {
    const created = await call<Conversation>({ method: "create", repositoryPath: path })
    if (!created?.id || !created.repositoryPath) throw Error("PC chưa xác nhận hội thoại mới")
    const conversation = { ...created, title: created.title || "Cuộc trò chuyện mới" }
    setConversations(previous => [conversation, ...previous.filter(item => item.id !== created.id)])
    await openConversation(conversation)
    setRepoPromptOpen(false)
  }
  const repositoryPaths = [...new Set(conversations.map(item => item.repositoryPath))]
  const openNewChatDialog = (path?: string | null) => {
    setNewChatRepository(path || selected?.repositoryPath || repositoryPaths[0] || "")
    setNewChatVendor("harness")
    setNewChatError("")
    setNewChatOpen(true)
    setDrawerOpen(false)
  }
  const createChosenConversation = async () => {
    const path = newChatRepository.trim()
    if (!path || newChatBusy) return
    setNewChatBusy(true)
    setNewChatError("")
    try {
      if (newChatVendor === "harness") {
        await createConversation(path)
      } else {
        const created = await transport.createVendorConversation(path, newChatVendor)
        if (!created?.id || created.chat_vendor?.extension_id !== newChatVendor)
          throw Error("Server chưa xác nhận hội thoại vendor")
        setConversations(previous => [created, ...previous.filter(item => item.id !== created.id)])
        await openConversation(created)
      }
      setNewChatOpen(false)
    } catch (cause) {
      setNewChatError(object(cause) && typeof cause.message === "string"
        ? cause.message : String(cause))
    } finally {
      setNewChatBusy(false)
    }
  }
  const navigationItems: readonly ConversationNavigationItem[] = useMemo(() => {
    const groups = new Map<string, Conversation[]>()
    for (const conversation of conversations) {
      const list = groups.get(conversation.repositoryPath) ?? []
      list.push(conversation); groups.set(conversation.repositoryPath, list)
    }
    return [...groups].map(([path, group]) => ({
      kind: "repository" as const, path,
      name: path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path,
      conversations: group.map(item => ({
        kind: "conversation" as const, id: item.id,
        title: item.title,
        icon: vendorIcon(item.chat_vendor?.extension_id),
        running: ui.activity.isRunning(item.id),
      })),
    }))
  }, [conversations, ui, running])
  const navigate = async (request: ConversationNavigationRequest) => {
    if (request.type === "select_conversation" || request.type === "open_conversation_in_sidebar") {
      const conversation = conversations.find(item => item.id === request.conversationId)
      if (!conversation) throw Error("Không còn hội thoại này trên PC")
      await openConversation(conversation)
    } else if (request.type === "add_repo") {
      setRepoPromptOpen(true)
      setDrawerOpen(false)
    } else if (request.type === "new_conversation" || request.type === "create_conversation") {
      openNewChatDialog(request.repositoryPath)
    } else if (request.type === "rename_conversation") {
      const result = await call<{ conversations: Conversation[] }>({
        method: "rename_conversation", conversationId: request.conversationId, title: request.title,
      })
      if (!Array.isArray(result.conversations)) throw Error("PC chưa xác nhận đổi tên")
      setConversations(result.conversations)
    } else if (request.type === "delete_conversation") {
      // A Web Host has a single active viewport. Release it before deleting
      // its owner so the server can drain any pending resync/paging requests;
      // never cancel a different conversation's background Session.
      const wasSelected = current.current?.owner === request.conversationId
      const oldView = wasSelected ? current.current : null
      if (oldView) {
        current.current = null
        await call({ method: "release_view", conversationId: oldView.owner,
          viewId: oldView.viewId })
      }
      let result: { conversations: Conversation[] }
      try {
        result = await call<{ conversations: Conversation[] }>({
          method: "delete_conversation", conversationId: request.conversationId,
        })
      } catch (cause) {
        // A failed delete does not orphan the current ChatContainer: reopen
        // its previous conversation from the original server-owned history.
        if (oldView) {
          const previous = conversations.find(item => item.id === oldView.owner)
          if (previous) await openConversation(previous)
        }
        throw cause
      }
      if (!Array.isArray(result.conversations)) throw Error("PC chưa xác nhận xóa")
      setConversations(result.conversations)
      if (view?.owner === request.conversationId) {
        const next = result.conversations[0]
        if (next) await openConversation(next)
        else { current.current = null; ui.forget(request.conversationId); setView(null) }
      }
    } else if (request.type === "copy_conversation_title") {
      await copyText(conversations.find(item => item.id === request.conversationId)?.title ?? "")
    } else if (request.type === "copy_conversation_database_path") {
      const result = await call<{ databasePath: string }>({
        method: "get_conversation_database_path", conversationId: request.conversationId,
      })
      await copyText(result.databasePath)
    }
  }
  const navigationRequests: ConversationNavigationRequestBuffer = {
    push: request => navigate(request).catch(report),
  }
  const page = (request: ChatPageRequest) => {
    const opened = current.current
    if (!opened || opened.viewId !== view?.viewId) return
    void call<ChatRenderBufferChange | false>({ method: "page", conversationId: opened.owner,
      viewId: opened.viewId, page: request }).then(result => {
      if (opened.viewId !== current.current?.viewId) return
      if (!result || result.type !== "batch" || result.direction !== request.direction
        || result.response?.requestId !== request.requestId) throw Error("PC trả trang lịch sử không hợp lệ")
      ui.receive({ type: "render", conversationId: opened.owner, viewId: opened.viewId, change: result })
    }).catch(cause => {
      opened.buffer.batch([], request.direction, {
        requestId: request.requestId, hasMore: true, rejected: true,
      })
      report(cause)
    })
  }
  const copySession = async (sendId: string) => {
    if (!view) return
    const pieces: string[] = [], cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const result = await call<{ text: string; nextCursor?: string }>({
        method: "copy_session_raw", conversationId: view.owner, sendId,
        ...(cursor ? { cursor } : {}),
      })
      if (typeof result.text !== "string" || result.nextCursor && cursors.has(result.nextCursor))
        throw Error("PC trả dữ liệu sao chép không hợp lệ")
      pieces.push(result.text); cursor = result.nextCursor
      if (cursor) cursors.add(cursor)
    } while (cursor)
    await copyText(pieces.join(""))
  }

  const chat = view ? <ChatContainer loadContainer={loadChatContainer}
          key={view.viewId}
          showHeader={false}
          selectionCore={selectionCore}
          conversationId={view.owner}
          conversationTitle={selected?.title}
          renderBuffer={view.buffer}
          terminalRequestBuffer={{ push: request => {
            if (request.type !== "finish_early") return
            const activeView = current.current
            if (!activeView || activeView.owner !== view.owner || activeView.viewId !== view.viewId)
              return Promise.reject(error("terminal_finish_early", "Terminal view is no longer active"))
            const activeSend = ui.activity.running(activeView.owner)
            if (!activeSend || request.sendId && request.sendId !== activeSend.sendId)
              return Promise.reject(error("terminal_finish_early", "Terminal Send is no longer active"))
            // Backend checks the native TerminalRun tool/terminal/Send binding
            // and pty=false before accepting this user feedback.
            return call({ method: "terminal_finish_early", conversationId: activeView.owner,
              sendId: activeSend.sendId, toolCallId: request.toolCallId,
              terminalId: request.terminalId, message: request.message }).then(() => undefined)
          } }}
          inputBuffer={inputBuffer}
          requestBuffer={{ push: page }}
          composerItems={composerItems}
          placeholder="Nhắn tin..."
          transcriptLoading={loading}
          composerLoading={restored?.viewId !== view.viewId && !running}
          canSend={!!running || restored?.viewId === view.viewId && modelAvailable}
          canCancel={!!running}
          activeSession={running}
          onNewConversation={() => {
            openNewChatDialog(selected?.repositoryPath)
          }}
          onPause={() => running ? call({ method: "pause", conversationId: view.owner,
            sendId: running.sendId }).then(() => undefined) : Promise.resolve()}
          onResume={() => running ? call({ method: "resume", conversationId: view.owner,
            sendId: running.sendId }).then(() => undefined) : Promise.resolve()}
          restoredModelSelection={restored?.model}
          recoveredSend={recoveredSends[view.owner]}
          onModelSelectionChange={model => setRestored(previous =>
            previous?.viewId === view.viewId ? { ...previous, model } : previous)}
          onComposerSelectionSnapshot={items => {
            void call({ method: "composer_snapshot", conversationId: view.owner,
              viewId: view.viewId, items }).catch(report)
          }}
          onAccessSelectionChange={value => {
            if (filesystemPermissionOptions.some(item => item.value === value)) {
              setRestored(previous => previous && { ...previous, filesystem: value })
              writeSetting({ method: "set_filesystem_mode", conversationId: view.owner,
                mode: value as FilesystemMode })
            } else {
              setRestored(previous => previous && { ...previous, access: value })
              writeSetting({ method: "set_access", conversationId: view.owner, access: value })
            }
          }}
          onHostLoopbackSelectionChange={enabled => {
            setRestored(previous => previous && { ...previous, loopback: enabled })
            writeSetting({ method: "set_host_loopback", conversationId: view.owner, enabled })
          }}
          readOnlyFolders={restored?.folders ?? []}
          listDirectory={path => transport.listDirectory(view.owner, path)}
          onReadOnlyFoldersChange={paths => {
            setRestored(previous => previous && { ...previous, folders: paths })
            writeSetting({ method: "set_read_only_folders", conversationId: view.owner, paths })
          }}
          queuedDrafts={{
            drafts: draftQueues[view.owner] ?? [],
            confirmed: confirmedDrafts[view.owner] ?? [],
            onRemove: draftId => { void call({ method: "remove_draft",
              conversationId: view.owner, draftId }).catch(report) },
            onConfirm: draftId => { void call({ method: "confirm_draft",
              conversationId: view.owner, draftId }).catch(report) },
            onEdit: (draftId, text) => call({ method: "edit_draft",
              conversationId: view.owner, draftId, text }).then(() => undefined),
          }}
          pendingWorkspaceAccess={workspaceApprovals.filter(item => item.conversationId === view.owner)}
          pendingTerminalUnsandboxed={terminalApprovals.filter(item => item.conversationId === view.owner)}
          pendingExtensionDeploy={[]}
          onWorkspaceAccessDecision={(requestId, allow) => {
            void call({ method: "workspace_access_decision", conversationId: view.owner, requestId, allow })
              .catch(report)
          }}
          onTerminalUnsandboxedDecision={(requestId, allow) => {
            void call({ method: "terminal_unsandboxed_decision", conversationId: view.owner, requestId, allow })
              .catch(report)
          }}
          onUndoFiles={(conversationId, sendId) => call({ method: "undo_files",
            conversationId, sendId }).then(() => undefined)}
          onCopySession={copySession}
          onRateSession={(sendId, rating) => call({ method: "rate_session",
            conversationId: view.owner, sendId, rating }).then(() => undefined)}
          connectedMcpServers={connectedMcp}
          onAddPanelOpen={() => {
            void call<{ servers: Array<{ id: string; name: string; connected: boolean }> }>({
              method: "mcp_list",
            }).then(result => {
              if (Array.isArray(result.servers)) setConnectedMcp(result.servers.filter(item =>
                item.connected).map(item => ({ serverId: item.id, name: item.name })))
            }).catch(report)
          }}
          imageUrl={id => transport.imageUrl(view.owner, id)}
          uploadImage={(file, progress) => transport.uploadImage(view.owner, file, progress)}
          onImageError={(_message, cause) => report(cause)}
          workspacePath={selected?.repositoryPath}
          copyText={copyText}
          scrollMode="tui" streamAnimation="flowtoken-fade"
        /> : <div className="web-empty">
          {bootstrap ? "Chọn hội thoại hoặc thêm thư mục để bắt đầu." : "Đang kết nối đến Harness trên PC..."}
        </div>
  return <div className="web-mobile"
    onTouchStartCapture={event => {
      const touch = event.touches[0]
      if (!drawerOpen && touch && touch.clientX <= 24)
        edgeSwipeStart.current = { x: touch.clientX, y: touch.clientY }
    }}
    onTouchEndCapture={event => {
      const touch = event.changedTouches[0]
      const start = edgeSwipeStart.current
      edgeSwipeStart.current = null
      if (!touch || !start || drawerOpen) return
      const dx = touch.clientX - start.x
      if (dx > 65 && dx > Math.abs(touch.clientY - start.y) * 1.4) setDrawerOpen(true)
    }}
    onPointerDownCapture={event => {
      if (drawerOpen || event.pointerType === "mouse" || event.clientX > 24) return
      edgeSwipeStart.current = { x: event.clientX, y: event.clientY }
    }}
    onPointerUpCapture={event => {
      const start = edgeSwipeStart.current
      edgeSwipeStart.current = null
      if (!start || drawerOpen) return
      const dx = event.clientX - start.x
      const dy = event.clientY - start.y
      if (dx > 65 && dx > Math.abs(dy) * 1.4) setDrawerOpen(true)
    }}>
    <main className="mobile-chat-main" aria-label="Nội dung hội thoại">
      {chat}
      <button type="button" className="mobile-navigation-toggle"
        aria-label="Mở điều hướng hội thoại"
        aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}>
        <Icon name="panel" size={20}/>
      </button>
      {failure && <div className="mobile-notice" role="alert">
        <span>{failure}</span>
        <button type="button" onClick={() => setFailure("")} aria-label="Đóng thông báo">
          <Icon name="close" size={16}/>
        </button>
      </div>}
    </main>
    {drawerOpen && <div className="mobile-drawer-layer"
      onTouchStartCapture={event => {
        const touch = event.touches[0]
        if (touch) drawerSwipeStart.current = { x: touch.clientX, y: touch.clientY }
      }}
      onTouchEndCapture={event => {
        const touch = event.changedTouches[0]
        const start = drawerSwipeStart.current
        drawerSwipeStart.current = null
        if (!touch || !start) return
        const dx = touch.clientX - start.x
        if (dx < -65 && -dx > Math.abs(touch.clientY - start.y) * 1.4) setDrawerOpen(false)
      }}
      onPointerDownCapture={event => {
        drawerSwipeStart.current = { x: event.clientX, y: event.clientY }
      }}
      onPointerUpCapture={event => {
        const start = drawerSwipeStart.current
        drawerSwipeStart.current = null
        if (!start) return
        const dx = event.clientX - start.x
        const dy = event.clientY - start.y
        if (dx < -65 && -dx > Math.abs(dy) * 1.4) setDrawerOpen(false)
      }}>
      <button className="mobile-drawer-backdrop" type="button"
        aria-label="Đóng điều hướng" onClick={() => setDrawerOpen(false)}/>
      <aside className="mobile-drawer hh-ui" aria-label="Điều hướng hội thoại">
        <ConversationNavigation items={navigationItems} state={ui.navigation}
          requestBuffer={navigationRequests} activity={ui.activity}
          brandLogoSrc={logo} canOpenInSidebar={false} embedded/>
      </aside>
    </div>}
    {repoPromptOpen && <div className="mobile-repo-overlay">
      <form className="mobile-repo-dialog" onSubmit={event => {
        event.preventDefault()
        if (repoPath.trim()) {
          setRepoPromptOpen(false)
          openNewChatDialog(repoPath.trim())
          setRepoPath("")
        }
      }}>
        <strong>Thêm thư mục trên PC</strong>
        <label htmlFor="remote-repo-path">Đường dẫn thư mục Windows</label>
        <input id="remote-repo-path" required value={repoPath}
          placeholder="D:\\homegrowh_harness" onChange={event => setRepoPath(event.target.value)}/>
        <div className="mobile-repo-actions">
          <button type="button" onClick={() => setRepoPromptOpen(false)}>Hủy</button>
          <button type="submit">Tiếp tục</button>
        </div>
      </form>
    </div>}
    {newChatOpen && <div className="mobile-new-chat-overlay">
      <form className="mobile-new-chat-dialog" role="dialog" aria-modal="true"
        aria-label="Tạo hội thoại mới" onSubmit={event => {
          event.preventDefault()
          void createChosenConversation()
        }}>
        <strong>Tạo hội thoại mới</strong>
        <label htmlFor="mobile-new-repository">Repository</label>
        {repositoryPaths.length > 0 && <select id="mobile-new-repository" value={newChatRepository}
          onChange={event => setNewChatRepository(event.target.value)}>
          {!repositoryPaths.includes(newChatRepository) && <option value={newChatRepository}>
            {newChatRepository || "Nhập đường dẫn bên dưới"}
          </option>}
          {repositoryPaths.map(path => <option key={path} value={path}>{path}</option>)}
        </select>}
        {repositoryPaths.length === 0 && <input aria-label="Đường dẫn repository"
          value={newChatRepository} required placeholder="D:\\homegrowh_harness"
          onChange={event => setNewChatRepository(event.target.value)}/>}
        <span className="mobile-new-chat-label">Chọn vendor</span>
        <div className="mobile-vendor-choices" role="radiogroup" aria-label="Vendor">
          {([
            ["harness", "Harness", logo],
            ["codex-gateway", "Codex", "./vendor-icons/codex.svg"],
            ["antigravity", "Antigravity", "./vendor-icons/antigravity.svg"],
          ] as const).map(([id, label, image]) =>
            <label className="mobile-vendor-choice" key={id} data-selected={newChatVendor === id}>
              <input type="radio" name="mobile-vendor" value={id}
                checked={newChatVendor === id} onChange={() => setNewChatVendor(id)}/>
              {id === "codex-gateway"
                ? <span className="mobile-vendor-codex" aria-hidden="true"
                  style={codexMaskStyle}/>
                : <img src={image} alt=""/>}
              <span>{label}</span>
            </label>)}
        </div>
        {newChatError && <p className="mobile-new-chat-error" role="alert">{newChatError}</p>}
        <div className="mobile-repo-actions">
          <button type="button" onClick={() => setNewChatOpen(false)}
            disabled={newChatBusy}>Hủy</button>
          <button type="submit" disabled={newChatBusy || !newChatRepository.trim()}>
            {newChatBusy ? "Đang tạo..." : "Tạo hội thoại"}
          </button>
        </div>
      </form>
    </div>}
  </div>
}

createRoot(document.getElementById("root")!).render(<StrictMode><MobileApp/></StrictMode>)
