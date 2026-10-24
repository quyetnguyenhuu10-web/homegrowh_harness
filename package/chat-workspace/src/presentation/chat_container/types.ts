/** UI contract corresponding to plugins/tui/src/chat_container/types.ts. */
import type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js"
import type { IconName } from "../icons.js"
import type { ActiveConversationSession } from "../navigation/activity.public.js"
import type { ReactNode } from "react"
import type { ImageAttachment, QueuedUserMessage } from "../../protocol.public.js"
export type { CancelRenderPayload, TerminalRenderPayload } from "../tool_renderer.types.js"
export type ChatContextUsage = { used: number | null; limit: number }
export type Subscription = () => void
export type Observable<T> = {
  value(): T
  subscribe(listener: (value: T) => void): Subscription
}
export type ChatActivityBuffer = Observable<string>
export type MutableChatActivityBuffer = ChatActivityBuffer & { set(value: string): void }
export type ChatContextUsageBuffer = Observable<ChatContextUsage>
export type MutableChatContextUsageBuffer = ChatContextUsageBuffer & { set(value: ChatContextUsage): void }

/** Optional browser terminal input path; PTY ownership remains with the caller. */
export type TerminalRequestBuffer = { push(request:
  | { type: "input"; terminalId: string; bytes: Uint8Array; source: "input" }
  | { type: "resize"; terminalId: string; columns: number; rows: number }
): void }

/** UI-only tool lifecycle, independent of the Session/Host payload contract. */
export type ToolLifecycle = {
  status: "running" | "completed" | "failed"
  startedAtMs: number
  finishedAtMs?: number
  token?: number
}

export type BannerStatus = "warning" | "waring" | "success" | "error"
export type BannerNotice = { id: number; summary: string; raw: string; status: BannerStatus }
export type PersistenceWarning = { pending: number }
export type ErrorBannerApi = {
  show(summary: string, raw: string, status: BannerStatus): void
  /** Returns the newest visible notice for backwards-compatible callers. */
  current(): BannerNotice | null
  /** Returns the visible notices in oldest-to-newest order. */
  all(): readonly BannerNotice[]
  subscribe(listener: (value: readonly BannerNotice[]) => void): Subscription
  /** Dismiss one notice, or all notices when no ID is supplied. */
  dismiss(id?: number): void
  dispose(): void
}
export type ChatErrorBannerRenderItem = {
  type: "error_banner"; summary: string; raw: string; status: BannerStatus
}

export type ChatRenderItem = { activeSessionId?: string } & (
  | { type: "user"; content: string; id?: string; inputId?: string; images?: ImageAttachment[] }
  | { type: "reply"; content: string; id?: string; streamId?: string; tokenStream?: { ownerId: string; frame: number } }
  | { type: "thinking"; content: string; id?: string; streamId?: string; seconds?: number; lifecycle?: ToolLifecycle; tokenStream?: { ownerId: string; frame: number } }
  | { [K in RenderToolName]: { type: "tool"; id?: string; name: K; payload: RenderToolPayloadMap[K]; lifecycle?: ToolLifecycle; callId?: string } }[RenderToolName])
export type WorkspaceAccessApprovalView = {
  requestId: string; conversationId: string; sendId: string; toolCallId?: string; path: string
  reason?: string
}
export type ExtensionDeployApprovalView = {
  requestId: string; conversationId: string; sendId: string; toolCallId: string
  extensionId: string; install: boolean
}
export type ChatPageDirection = "older" | "newer"
export type ChatPageRequest = { type: "page"; requestId: number; direction: ChatPageDirection }
export type ChatPageResponse = { requestId: number; hasMore: boolean; hasOlder?: boolean; hasNewer?: boolean;
  /** Caller refused/dropped this page. Settle UI without consuming the edge. */
  rejected?: boolean }
export type ChatRequestBuffer = { push(request: ChatPageRequest): void }
export type ChatRenderBufferMutation =
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[] }
  | { type: "update"; id: string; item: ChatRenderItem }
  | { type: "trim_start" | "trim_end"; count: number }
  | { type: "clear" }
export type ChatRenderBufferChange =
  | { type: "error_banner"; item: ChatErrorBannerRenderItem }
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[]; response?: ChatPageResponse }
  | { type: "update"; id: string; item: ChatRenderItem }
  | { type: "trim_start" | "trim_end"; count: number }
  | { type: "clear" }
  | { type: "batch"; mutations: readonly ChatRenderBufferMutation[]; direction?: ChatPageDirection; response?: ChatPageResponse }
export type ChatRenderBuffer = {
  snapshot(): readonly ChatRenderItem[]
  subscribe(listener: (value: ChatRenderBufferChange) => void): Subscription
}
export type MutableChatRenderBuffer = ChatRenderBuffer & {
  push(item: ChatRenderItem | ChatErrorBannerRenderItem): void
  append(items: readonly ChatRenderItem[], response?: ChatPageResponse): void
  prepend(items: readonly ChatRenderItem[], response?: ChatPageResponse): void
  update(id: string, item: ChatRenderItem): boolean
  trimStart(count: number): void
  trimEnd(count: number): void
  batch(mutations: readonly ChatRenderBufferMutation[], direction?: ChatPageDirection, response?: ChatPageResponse): void
  clear(): void
}
export type { AttachmentAsset, ImageAttachment } from "../../protocol.public.js"
export type ChatInput = { type: "send"; id: string; text: string; items: Record<string, unknown>;
  images?: ImageAttachment[]; conversationId?: string }
export type ChatInputBuffer = { push(input: ChatInput): void | boolean | Promise<boolean> }
/** Presentation only. Queue ownership, ordering and native submission stay in the caller. */
export type ChatQueuedDrafts = {
  drafts: readonly QueuedUserMessage[]
  onRemove(draftId: string): void | Promise<void>
  onConfirm(draftId: string): void | Promise<void>
}
export type ChatComposerOption<T = unknown> = { label: string; description?: string; value: T; icon?: IconName }
export type ChatComposerSelectItem<T = unknown> = {
  kind?: "select"; id: string; label: string; options: readonly ChatComposerOption<T>[]
  selectedIndex?: number
  /** Explicitly place this caller-defined selection beside the + button. */
  placement?: "permission"
  dependsOn?: {
    id: string; optionsByValue: Readonly<Record<string, readonly ChatComposerOption<T>[]>>
    selectedIndexByValue?: Readonly<Record<string, number>>
  }
}
export type ChatComposerModelItem = {
  kind: "model"; id: string; label: string; selectedIndex?: number
  models: readonly ModelMenuItem[]
}
export type ChatComposerContextWindowItem = { kind: "context_window"; usageBuffer: ChatContextUsageBuffer }
export type ChatComposerItem = ChatComposerSelectItem | ChatComposerModelItem | ChatComposerContextWindowItem
/** The + menu has no implicit entries or built-in actions. */
export type ChatComposerAddItem = {
  id: string
  label: string
  description?: string
  icon: IconName
  disabled?: boolean
}
export type ModelMenuItem = {
  model_id: string; name: string; provider: string; description?: string; context_limit?: number
}
export type ChatContainerMenuData = {
  models: readonly (ModelMenuItem & { reasoning_efforts?: readonly string[]; reasoning_effort?: string })[]
  activeModelId: string
  contextUsageBuffer: ChatContextUsageBuffer
}
export type ChatContainerOptions = {
  /** Presentation owner. Navigation is composed independently by the caller. */
  conversationId?: string
  /** Caller-owned conversation title; does not belong to the transcript buffer. */
  conversationTitle?: string
  /** The surrounding Desktop layout owns the panel; ChatContainer only emits a click. */
  onRightPanelToggle?: () => void
  rightPanelOpen?: boolean
  /** Fourth column is the Host-owned extension icon rail, independent of panel content. */
  onExtensionRailToggle?: () => void
  extensionRailOpen?: boolean
  /** Only the caller decides whether the current chat accepts Send. */
  canSend?: boolean
  /** Current conversation has an active Session. Cancel targets its owner ID. */
  canCancel?: boolean
  /** Trusted active Session metadata; never infer a new Session from historical rows. */
  activeSession?: ActiveConversationSession | null
  renderBuffer: ChatRenderBuffer
  /** Caller-owned loading phases. Existing streamed rows remain visible. */
  transcriptLoading?: boolean
  composerLoading?: boolean
  /** Catalog readiness belongs to the caller; opening its popup stays immediate. */
  modelCatalogLoading?: boolean
  /** Optional overlay inside the message viewport. The composer stays mounted. */
  transcriptOverlay?: ReactNode
  /** Optional, presentation-only FlowToken fade for live assistant replies. */
  streamAnimation?: "flowtoken-fade"
  /** Follow TUI's pinned-bottom/anchor scroll behavior and retain the status row. */
  scrollMode?: "tui"
  /** Independent layout floor: prevent short-lived Markdown reflows from
   * shrinking the transcript. Does not control scrolling or follow-bottom. */
  monotonicMinHeight?: boolean
  terminalRequestBuffer?: TerminalRequestBuffer
  inputBuffer: ChatInputBuffer
  queuedDrafts?: ChatQueuedDrafts
  /** Base directory only for displaying absolute tool-path tooltips; no filesystem access. */
  workspacePath?: string
  /** Caller-owned action for the repository link on an empty conversation. */
  onOpenRepository?: (path: string) => void
  errorBanner?: ErrorBannerApi
  persistenceWarning?: PersistenceWarning | null
  /** UI runtime supplies a platform clipboard operation; browser callers may omit it. */
  copyText?: (text: string) => Promise<void>
  requestBuffer?: ChatRequestBuffer
  activityBuffer?: ChatActivityBuffer
  composerItems?: readonly ChatComposerItem[]
  /** Reinitialize only the composer when an async caller restores its saved selections.
   * Do not remount ChatContainer: transcript scroll, paging and its loading overlay stay independent. */
  composerSelectionKey?: string
  /** User-initiated model/reasoning change; persistence belongs to the caller. */
  onModelSelectionChange?: (selection: { model_id: string; reasoning_effort?: string }) => void
  /** The Desktop owner persists permission changes independently of Send. */
  onAccessSelectionChange?: (access: string) => void
  /** The Desktop owner persists host loopback permission independently of Internet access. */
  onHostLoopbackSelectionChange?: (enabled: boolean) => void
  /** Trusted Host requests: rendered inside the matching public tool group. */
  pendingWorkspaceAccess?: readonly WorkspaceAccessApprovalView[]
  onWorkspaceAccessDecision?: (requestId: string, allow: boolean) => void
  pendingExtensionDeploy?: readonly ExtensionDeployApprovalView[]
  onExtensionDeployDecision?: (requestId: string, allow: boolean) => void
  menuData?: ChatContainerMenuData
  /** When omitted or empty, no + button/menu is rendered. */
  addPanelItems?: readonly ChatComposerAddItem[]
  /** Caller owns all actions (attachment, search, etc.); the UI only emits IDs. */
  onAddPanelSelect?: (id: string) => void
  /** Binary upload belongs to the Desktop transport, not the display component. */
  uploadImage?: (file: File, onProgress: (loaded: number, total: number) => void) => Promise<ImageAttachment>
  imageUrl?: (id: string) => string
  onImageError?: (message: string) => void
  placeholder?: string
}
