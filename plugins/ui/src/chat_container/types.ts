/** UI contract corresponding to plugins/tui/src/chat_container/types.ts. */
import type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js"
import type { IconName } from "../icons.js"
import type { ReactNode } from "react"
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
  status: "running" | "completed"
  startedAtMs: number
  finishedAtMs?: number
  token?: number
}

export type BannerStatus = "warning" | "waring" | "success" | "error"
export type BannerNotice = { id: number; summary: string; raw: string; status: BannerStatus }
export type ErrorBannerApi = {
  show(summary: string, raw: string, status: BannerStatus): void
  current(): BannerNotice | null
  subscribe(listener: (value: BannerNotice | null) => void): Subscription
  dismiss(): void
  dispose(): void
}
export type ChatErrorBannerRenderItem = {
  type: "error_banner"; summary: string; raw: string; status: BannerStatus
}

export type ChatRenderItem =
  | { type: "user"; content: string; id?: string; inputId?: string }
  | { type: "reply"; content: string; id?: string; streamId?: string; tokenStream?: { ownerId: string; frame: number } }
  | { type: "thinking"; content: string; id?: string; streamId?: string; seconds?: number; lifecycle?: ToolLifecycle; tokenStream?: { ownerId: string; frame: number } }
  | { [K in RenderToolName]: { type: "tool"; id?: string; name: K; payload: RenderToolPayloadMap[K]; lifecycle?: ToolLifecycle; callId?: string } }[RenderToolName]
export type ChatPageDirection = "older" | "newer"
export type ChatPageRequest = { type: "page"; requestId: number; direction: ChatPageDirection }
export type ChatPageResponse = { requestId: number; hasMore: boolean; hasOlder?: boolean; hasNewer?: boolean }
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
export type ChatInput = { type: "send"; id: string; text: string; items: Record<string, unknown>; conversationId?: string }
export type ChatInputBuffer = { push(input: ChatInput): void }
export type ChatComposerOption<T = unknown> = { label: string; description?: string; value: T }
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
  /** Only the caller decides whether the current chat accepts Send. */
  canSend?: boolean
  renderBuffer: ChatRenderBuffer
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
  /** Base directory only for displaying absolute tool-path tooltips; no filesystem access. */
  workspacePath?: string
  errorBanner?: ErrorBannerApi
  /** UI runtime supplies a platform clipboard operation; browser callers may omit it. */
  copyText?: (text: string) => Promise<void>
  requestBuffer?: ChatRequestBuffer
  activityBuffer?: ChatActivityBuffer
  composerItems?: readonly ChatComposerItem[]
  menuData?: ChatContainerMenuData
  /** When omitted or empty, no + button/menu is rendered. */
  addPanelItems?: readonly ChatComposerAddItem[]
  /** Caller owns all actions (attachment, search, etc.); the UI only emits IDs. */
  onAddPanelSelect?: (id: string) => void
  placeholder?: string
}
