import type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js"
import type { ModelMenuItem } from "../menu_model/model-menu.contract.js"
import type { BannerStatus, ErrorBannerApi } from "../error_banner/store.contract.js";

type ChatRenderBase = {
  id?: string
}

export type ChatUserRenderItem = ChatRenderBase & {
  type: "user"
  content: string
  /** Original ChatInput.id; used to reconcile a local Send with its DB row. */
  inputId?: string
}

export type ChatThinkingRenderItem = ChatRenderBase & {
  type: "thinking"
  content: string
  seconds?: number
}

export type ChatReplyRenderItem = ChatRenderBase & {
  type: "reply"
  content: string
}

export type ChatToolRenderItem = {
  [K in RenderToolName]: ChatRenderBase & {
    type: "tool"
    name: K
    payload: RenderToolPayloadMap[K]
  }
}[RenderToolName]

export type ChatRenderItem =
  | ChatUserRenderItem
  | ChatToolRenderItem
  | ChatThinkingRenderItem
  | ChatReplyRenderItem

/** Transient overlay event; never participates in transcript history or paging. */
export type ChatErrorBannerRenderItem = {
  type: "error_banner"
  summary: string
  raw: string
  status: BannerStatus
}

export type ChatPageDirection = "older" | "newer"

export type ChatPageRequest = {
  type: "page"
  requestId: number
  direction: ChatPageDirection
}

export type ChatRequestBuffer = {
  push(request: ChatPageRequest): void
}

export type ChatPageResponse = {
  requestId: number
  hasMore: boolean
  hasOlder?: boolean
  hasNewer?: boolean
  rejected?: boolean
}

export type ChatRenderBufferMutation =
  | {
      type: "append"
      items: readonly ChatRenderItem[]
    }
  | {
      type: "prepend"
      items: readonly ChatRenderItem[]
    }
  | {
      /** The shared presentation core may replace a contiguous window in one
       * batch. TUI re-reads its authoritative snapshot and keeps its anchor. */
      type: "splice"
      index: number
      deleteCount: number
      items: readonly ChatRenderItem[]
    }
  | {
      type: "update"
      id: string
      item: ChatRenderItem
    }
  | {
      type: "trim_start"
      count: number
    }
  | {
      type: "trim_end"
      count: number
    }
  | {
      type: "clear"
    }

export type ChatRenderBufferChange =
  | {
      type: "error_banner"
      item: ChatErrorBannerRenderItem
    }
  | {
      type: "append"
      items: readonly ChatRenderItem[]
      response?: ChatPageResponse
    }
  | {
      type: "prepend"
      items: readonly ChatRenderItem[]
      response?: ChatPageResponse
    }
  | {
      type: "update"
      id: string
      item: ChatRenderItem
    }
  | {
      type: "trim_start"
      count: number
    }
  | {
      type: "trim_end"
      count: number
    }
  | {
      type: "clear"
    }
  | {
      type: "batch"
      mutations: readonly ChatRenderBufferMutation[]
      direction?: ChatPageDirection
      response?: ChatPageResponse
    }

export type ChatRenderBuffer = {
  snapshot(): readonly ChatRenderItem[]
  subscribe(listener: (change: ChatRenderBufferChange) => void): () => void
}

export type MutableChatRenderBuffer = ChatRenderBuffer & {
  push(item: ChatRenderItem | ChatErrorBannerRenderItem): void
  append(items: readonly ChatRenderItem[], response?: ChatPageResponse): void
  prepend(items: readonly ChatRenderItem[], response?: ChatPageResponse): void
  update(id: string, item: ChatRenderItem): boolean
  trimStart(count: number): void
  trimEnd(count: number): void
  batch(
    mutations: readonly ChatRenderBufferMutation[],
    direction?: ChatPageDirection,
    response?: ChatPageResponse,
  ): void
  clear(): void
}

export type ChatComposerOption<T = unknown> = {
  label: string
  description?: string
  value: T
}

export type ChatComposerSelectItem<T = unknown> = {
  kind?: "select"
  id: string
  label: string
  options: readonly ChatComposerOption<T>[]
  selectedIndex?: number
  /** Hidden if the selected parent value does not supply options. */
  dependsOn?: {
    id: string
    optionsByValue: Readonly<Record<string, readonly ChatComposerOption<T>[]>>
    selectedIndexByValue?: Readonly<Record<string, number>>
  }
}

/** Dedicated model picker; the model catalog remains owned by the menu component. */
export type ChatComposerModelItem = {
  kind: "model"
  id: string
  label: string
  models: readonly ModelMenuItem[]
  selectedIndex?: number
  dependsOn?: never
}

export type ChatComposerContextWindowItem = {
  kind: "context_window"
  usageBuffer: ChatContextUsageBuffer
}

export type ChatComposerItem<T = unknown> =
  | ChatComposerSelectItem<T>
  | ChatComposerModelItem
  | ChatComposerContextWindowItem

export type ChatInput = {
  type: "send"
  id: string
  text: string
  items: Record<string, unknown>
}

export type ChatInputBuffer = {
  push(input: ChatInput): void
}

export type ChatActivityBuffer = {
  value(): string
  subscribe(listener: (value: string) => void): () => void
}

export type MutableChatActivityBuffer = ChatActivityBuffer & {
  set(value: string): void
}

export type ChatContextUsage = {
  /** null means this Session has not reported an authoritative usage yet. */
  used: number | null
  limit: number
}

export type ChatContextUsageBuffer = {
  value(): ChatContextUsage
  subscribe(listener: (value: ChatContextUsage) => void): () => void
}

export type MutableChatContextUsageBuffer = ChatContextUsageBuffer & {
  set(value: ChatContextUsage): void
}

/** Raw selection data: only ChatContainer defines menus and their labels. */
export type ChatContainerMenuData = {
  models: readonly {
    model_id: string
    name: string
    provider: string
    context_limit?: number
    reasoning_efforts?: readonly string[]
    reasoning_effort?: string
  }[]
  activeModelId: string
  accessOptions: readonly { id: string; description: string }[]
  activeAccessId?: string
  contextUsageBuffer: ChatContextUsageBuffer
}

export type ChatContainerOptions = {
  renderBuffer: ChatRenderBuffer
  inputBuffer: ChatInputBuffer
  errorBanner?: ErrorBannerApi
  requestBuffer?: ChatRequestBuffer
  activityBuffer?: ChatActivityBuffer
  composerItems?: readonly ChatComposerItem[]
  menuData?: ChatContainerMenuData
  placeholder?: string
}
