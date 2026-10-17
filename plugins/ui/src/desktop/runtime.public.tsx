import { useEffect, useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { ChatContainer } from "../chat_container/container.public.js"
import { ConversationSplitLayout } from "../navigation/split_layout.public.js"
import { createChatActivityBuffer, createChatContextUsageBuffer } from "../chat_container/buffers.js"
import { createErrorBanner } from "../error_banner/banner.public.js"
import { menuItems } from "../chat_container/menu_data.js"
import type { ConversationNavigationItem, ConversationNavigationRequest } from "../navigation/navigation.public.js"
import type { ChatInput } from "../chat_container/types.js"
import { error, object, type Bootstrap, type Conversation, type DesktopBridge, type DesktopRequest, type HostEvent } from "../../../../package/desktop_protocol/src/protocol.public.js"
import { createDesktopUiState } from "./state.js"
import { ConversationLoading } from "./conversation_loading.js"
// oxlint-disable-next-line import/no-unassigned-import -- application viewport stylesheet
import "./styles.css"

declare global { interface Window { desktop: DesktopBridge } }
function isBootstrap(value: unknown): value is Bootstrap {
  return object(value) && Array.isArray(value.conversations) && Array.isArray(value.models)
    && Array.isArray(value.accessOptions) && typeof value.selectedId === "string"
    && typeof value.activeModelId === "string" && Array.isArray(value.activeSends)
}
function App() {
  const [ui] = useState(createDesktopUiState)
  const [banner] = useState(createErrorBanner)
  const [activity] = useState(createChatActivityBuffer)
  const [usage] = useState(() => createChatContextUsageBuffer({ used: null, limit: 0 }))
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [view, setView] = useState<ReturnType<typeof ui.open> | null>(null)
  const [loading, setLoading] = useState<{ viewId: string; historyReady: boolean } | null>(null)
  const [startupRevealed, setStartupRevealed] = useState(false)
  const [startupError, setStartupError] = useState("")
  const sequence = useRef(0)
  const waitingForView = !!view && loading?.viewId === view.viewId
    && !loading.historyReady
  const startupReady = !!bootstrap && !!view
    && loading?.viewId === view.viewId && loading.historyReady
  useEffect(() => {
    if (startupError) document.documentElement.dataset.desktopStartupError = "true"
    else if (startupReady) {
      document.documentElement.dataset.desktopReady = "true"
      setStartupRevealed(true)
    }
  }, [startupError, startupReady])
  const call = async (request: DesktopRequest) => {
    const result = await window.desktop.request(request)
    if (result.error) { banner.show(result.error.message, JSON.stringify(result.error, null, 2), "error"); throw result.error }
    return result.value
  }
  const report = (cause: unknown) => { banner.show(object(cause) && typeof cause.message === "string"
    ? cause.message : "Desktop request failed", JSON.stringify(cause, null, 2), "error") }
  const open = async (conversation: Conversation) => {
    const next = ui.open(conversation.id, `${++sequence.current}:${crypto.randomUUID()}`)
    ui.navigation.open(conversation.id, conversation.repositoryPath)
    activity.set(ui.activity.isRunning(conversation.id) ? "Đang gọi mô hình" : ""); setView(next)
    setLoading({ viewId: next.viewId, historyReady: false })
    try {
      await call({ method: "open", conversationId: conversation.id, viewId: next.viewId })
    } finally {
      // A slower, older open must never clear the loading state of a newer view.
      setLoading(current => current?.viewId === next.viewId ? { ...current, historyReady: true } : current)
    }
  }
  useEffect(() => {
    let live = true
    const stop = window.desktop.subscribe((event: HostEvent) => {
      ui.receive(event)
      if (event.type === "catalog") setConversations(event.conversations)
      if (event.type === "error") report(event.error)
      if (event.type === "status" && ui.current()?.owner === event.conversationId) activity.set(event.text)
    })
    void call({ method: "bootstrap" }).then(async value => {
      if (!live) return undefined
      if (!isBootstrap(value)) throw error("bootstrap", "Desktop returned invalid menu data")
      setBootstrap(value); setConversations(value.conversations)
      for (const event of value.activeSends) ui.activity.observe(event)
      const model = value.models.find(item => item.model_id === value.activeModelId)
      usage.set({ used: null, limit: model?.context_limit ?? 0 })
      const selected = value.conversations.find(item => item.id === value.selectedId)
      if (!selected) throw error("bootstrap", "Initial conversation is missing")
      await open(selected)
      return undefined
    }).catch(cause => { if (live) { report(cause); setStartupError(object(cause) && typeof cause.message === "string" ? cause.message : "Không thể mở Desktop") } })
    return () => { live = false; stop(); banner.dispose() }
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
    const path = request.type === "add_repo" ? await window.desktop.chooseRepository()
      : request.repositoryPath ?? ui.navigation.snapshot().repositoryPath
    if (!path) return
    const created = await call({ method: "create", repositoryPath: path })
    if (!object(created) || typeof created.id !== "string" || typeof created.repositoryPath !== "string") throw error("create", "Invalid conversation response")
    await open({ id: created.id, repositoryPath: created.repositoryPath, title: "Cuộc trò chuyện mới" })
  }
  const send = (input: ChatInput) => {
    const current = ui.current()
    if (!current || input.conversationId !== current.owner) return
    // Append synchronously, before IPC/Hub, permission locking or DB work.
    ui.optimistic(current.owner, input)
    void (async () => {
      // Reopen the latest history window while UI retains the optimistic row.
      // No provisional identity, duplicate bubble or DOM replacement.
      await call({ method: "open", conversationId: current.owner, viewId: current.viewId })
      await call({ method: "send", input })
    })().catch(report)
  }
  const composerItems = useMemo(() => bootstrap ? [
    ...menuItems({ models: bootstrap.models, activeModelId: bootstrap.activeModelId, contextUsageBuffer: usage }),
    { id: "access", label: "Quyền truy cập", placement: "permission" as const,
      selectedIndex: Math.max(0, bootstrap.accessOptions.findIndex(item => item.id === "none")),
      options: bootstrap.accessOptions.map(item => ({ label: item.network_access === "none" ? "Không có mạng" : "Internet đầu ra", value: item.id })) },
  ] : [], [bootstrap, usage])
  // Compose the complete UI behind the splash as soon as bootstrap is available.
  // The splash hides as soon as initial history is ready; animation never gates it.
  if (!bootstrap || !view) return <ConversationLoading failure={startupError}/>
  return <ConversationSplitLayout navigation={{ items: navigationItems, state: ui.navigation, activity: ui.activity,
    requestBuffer: { push: request => { void navigate(request).catch(report) } } }}>
    <ChatContainer key={view.viewId} renderBuffer={view.buffer} conversationId={view.owner}
    transcriptOverlay={waitingForView && startupRevealed
      ? <ConversationLoading/> : undefined}
    inputBuffer={{ push: send }} requestBuffer={{ push: page => {
      const current = ui.current()
      if (current) void call({ method: "page", conversationId: current.owner, viewId: current.viewId, page }).catch(cause => {
        // A failed page must settle this UI request without moving the anchor.
        current.buffer.batch([], page.direction, { requestId: page.requestId, hasMore: true }); report(cause)
      })
    } }} workspacePath={conversations.find(item => item.id === view.owner)?.repositoryPath}
    activityBuffer={activity} composerItems={composerItems} errorBanner={banner}
    copyText={async text => { const result = await window.desktop.copyText(text); if (result.error) throw result.error }}
    scrollMode="tui" streamAnimation="flowtoken-fade"/>
  </ConversationSplitLayout>
}
const root = document.getElementById("root")
if (!root) throw Error("Desktop root is missing")
createRoot(root).render(<App/> )
