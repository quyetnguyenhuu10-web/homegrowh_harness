/** UI contract corresponding to plugins/tui/src/chat_container/types.ts. */
import type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.js"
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

export type CancelRenderPayload =
  | { status: "running" }
  | { status: "completed" }
  | { status: "failed"; error: { message: string } }
export type TerminalRenderPayload = {
  action: string
  arguments: Record<string, unknown>
  result: Record<string, unknown> | null
  success: boolean
  failureMessage?: string
}
export type ChatRenderItem =
  | { type: "user" | "reply" | "thinking"; content: string; id?: string; seconds?: number }
  | { [K in RenderToolName]: { type: "tool"; id?: string; name: K; payload: RenderToolPayloadMap[K] } }[RenderToolName]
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
export type ChatInput = { type: "send"; id: string; text: string; items: Record<string, unknown> }
export type ChatInputBuffer = { push(input: ChatInput): void }
export type ChatComposerOption<T = unknown> = { label: string; description?: string; value: T }
export type ChatComposerSelectItem<T = unknown> = {
  kind?: "select"; id: string; label: string; options: readonly ChatComposerOption<T>[]
  selectedIndex?: number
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
export type ModelMenuItem = {
  model_id: string; name: string; provider: string; description?: string; context_limit?: number
}
export type ChatContainerMenuData = {
  models: readonly (ModelMenuItem & { reasoning_efforts?: readonly string[]; reasoning_effort?: string })[]
  activeModelId: string
  accessOptions: readonly { id: string; description: string }[]
  activeAccessId?: string
  contextUsageBuffer: ChatContextUsageBuffer
}
export type ChatContainerOptions = {
  renderBuffer: ChatRenderBuffer
  inputBuffer: ChatInputBuffer
  /** Base directory only for displaying absolute tool-path tooltips; no filesystem access. */
  workspacePath?: string
  errorBanner?: ErrorBannerApi
  requestBuffer?: ChatRequestBuffer
  activityBuffer?: ChatActivityBuffer
  composerItems?: readonly ChatComposerItem[]
  menuData?: ChatContainerMenuData
  placeholder?: string
}
