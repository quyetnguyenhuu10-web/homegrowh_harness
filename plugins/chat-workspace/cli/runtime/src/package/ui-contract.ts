import type { HHError } from "../error.contract.js"

/** Process-neutral wire shapes. Host owns these contracts and presentation state independently. */
export type ChatInput = { type: "send"; id: string; text: string; items: Record<string, unknown> }
export type ChatInputBuffer = { push(input: ChatInput): void }
export type ChatPageDirection = "older" | "newer"
export type ChatPageRequest = { type: "page"; requestId: number; direction: ChatPageDirection }
export type ChatRequestBuffer = { push(request: ChatPageRequest): void }
export type ChatPageResponse = {
  requestId: number; hasMore: boolean; hasOlder?: boolean; hasNewer?: boolean;
  /** No window change was applied; the caller may request this edge again. */
  rejected?: boolean
}
export type CancelRenderPayload =
  | { status: "running" } | { status: "completed" } | { status: "failed"; error: HHError }

type WebResult =
  | { action: "search"; query: string; engine: "auto" | "duckduckgo" | "bing" | "google";
      engines: ("duckduckgo" | "bing" | "google")[];
      results: { title: string; url: string; snippet: string; engine: "duckduckgo" | "bing" | "google" }[] }
  | { action: "fetch"; url: string; finalUrl: string; title: string | null; mime: string;
      bytes: number; format: "markdown" | "text" | "html"; content: string; links: { text: string; url: string }[] }
type TerminalPayload = {
  action: string; arguments: Record<string, unknown>; result: Record<string, unknown> | null
  success: boolean; failureMessage?: string; error?: HHError
  stream?: { ansiBase64: string; completed: boolean }
}
type ViewImagePayload = {
  source: string; sourceKind: "path" | "url"
  image: { asset_id: string; mime_type: string; size_bytes: number } | null
  success: boolean; failureMessage?: string; error?: HHError
}
type ComputerResultBase = { success: boolean; failureMessage?: string; error?: HHError }
type ComputerWindowEntry = {
  window: string; title: string; processId: number; foreground: boolean; visible: boolean
}
type ComputerElementEntry = {
  index: number; name: string; controlType: number; enabled: boolean; offscreen: boolean
}
type ComputerUsePayload = ComputerResultBase & {
  window: string; target: string; action: string
}
type ComputerScreenshotPayload = ComputerResultBase & {
  window: string; image: { mime: string; width: number; height: number } | null
}
type ComputerGetWindowPayload = ComputerResultBase & {
  window: string; info: {
    title: string; processId: number; className: string; x: number; y: number;
    width: number; height: number; foreground: boolean; minimized: boolean; maximized: boolean
  } | null
  elements: ComputerElementEntry[]; truncated: boolean
}
type ComputerScanWindowsPayload = ComputerResultBase & { windows: ComputerWindowEntry[] }
type ComputerSessionPayload = ComputerResultBase & { active: boolean }
type ToolPayloads = {
  cancel: CancelRenderPayload
  read: { filePath: string; offset: number; limit: number; output: string; success: boolean; failureMessage?: string; error?: HHError;
    reads?: { filePath: string; offset?: number; limit?: number }[] }
  shell: { command: string; output: string; description: string; error?: HHError }
  write: { content: string; path: string; success: boolean; failureMessage?: string; error?: HHError }
  edit: { oldContent: string; newContent: string; path: string; success: boolean; startLine: number; context: number; failureMessage: string; error?: HHError }
  glob: { pattern: string; path: string; success: boolean; result: { title: string; metadata: { count: number; truncated: boolean }; output: string } | null; failureMessage?: string; error?: HHError }
  grep: { pattern: string; path: string; include: string[]; success: boolean; result: { title: string; metadata: { matches: number; truncated: boolean }; output: string } | null; failureMessage?: string; error?: HHError }
  web: { action: "search" | "fetch"; target: string; success: boolean; result: WebResult | null; failureMessage?: string; error?: HHError }
  todo_write: { todos: { content: string; status: "pending" | "in_progress" | "completed" | "cancelled"; priority: "high" | "medium" | "low" }[]; success: boolean; failureMessage?: string; error?: HHError }
  summary: { status: "running"; startedAtMs: number; seconds: number }
    | { status: "completed"; seconds?: number } | { status: "failed"; seconds?: number }
}
type ComputerActionToolName =
  | "ComputerMovePoint" | "ComputerLeftClickPoint" | "ComputerRightClickPoint"
  | "ComputerDoubleClickPoint" | "ComputerScrollPoint" | "ComputerTypeTextPoint"
  | "ComputerPressKeyPoint" | "ComputerDragPoint"
  | "ComputerMoveElement" | "ComputerLeftClickElement" | "ComputerRightClickElement"
  | "ComputerDoubleClickElement" | "ComputerScrollElement" | "ComputerTypeTextElement"
  | "ComputerPressKeyElement" | "ComputerDragElement"
export type RenderToolPayloadMap = ToolPayloads & Record<ComputerActionToolName, ComputerUsePayload> & {
  ComputerRegisterSession: ComputerSessionPayload
  ComputerCancelSession: ComputerSessionPayload
  ComputerListElements: ComputerResultBase & {
    window: string; elements: ComputerElementEntry[]; truncated: boolean
  }
  ComputerScreenshotWindow: ComputerScreenshotPayload
  ComputerGetWindow: ComputerGetWindowPayload
  ComputerScanWindows: ComputerScanWindowsPayload
  Shell: ToolPayloads["shell"]
  view_image: ViewImagePayload
  Terminal: TerminalPayload
  TerminalRun: TerminalPayload
  TerminalWrite: TerminalPayload
  TerminalManager: TerminalPayload
  TerminalStatus: TerminalPayload
  TerminalList: TerminalPayload
  TerminalKill: TerminalPayload
  edit_file: ToolPayloads["edit"]
  webfetch: ToolPayloads["web"]
  todowrite: ToolPayloads["todo_write"]
}
export type RenderToolName = keyof RenderToolPayloadMap
type RenderBase = { id?: string }
export type ChatToolRenderItem = { [K in RenderToolName]: RenderBase & { type: "tool"; name: K; payload: RenderToolPayloadMap[K]; callId?: string } }[RenderToolName]
export type ChatRenderItem = RenderBase & (
  | { type: "user"; content: string; inputId?: string }
  | { type: "reply"; content: string; streamId?: string }
  | { type: "thinking"; content: string; seconds?: number; streamId?: string }
  | ChatToolRenderItem
)
export type ChatErrorBannerRenderItem = { type: "error_banner"; summary: string; raw: string; status: "error" | "warning" | "waring" | "success" }
export type ChatRenderBufferMutation =
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[] }
  | { type: "update"; id: string; item: ChatRenderItem }
  | { type: "splice"; index: number; deleteCount: number; items: readonly ChatRenderItem[] }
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
  subscribe(listener: (change: ChatRenderBufferChange) => void): () => void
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
export type ChatActivityBuffer = { value(): string; subscribe(listener: (value: string) => void): () => void }
export type MutableChatActivityBuffer = ChatActivityBuffer & { set(value: string): void }
export type ChatContextUsage = { used: number | null; limit: number }
export type ChatContextUsageBuffer = { value(): ChatContextUsage; subscribe(listener: (value: ChatContextUsage) => void): () => void }
export type MutableChatContextUsageBuffer = ChatContextUsageBuffer & { set(value: ChatContextUsage): void }

export type TerminalInfo = { terminalId: string; pid?: number; status: "starting" | "running" | "exited" | "failed" | "killed" }
export type TerminalRequest =
  | { type: "attach"; terminalId: string }
  | { type: "detach"; terminalId: string }
  | { type: "input"; terminalId: string; bytes: Uint8Array; source: "input" | "response" }
  | { type: "resize"; terminalId: string; columns: number; rows: number }
export type TerminalRequestBuffer = { push(request: TerminalRequest): void }
export type TerminalDisplayEvent =
  | { type: "replace"; terminals: readonly TerminalInfo[] }
  | { type: "upsert"; terminal: TerminalInfo }
  | { type: "remove"; terminalId: string }
  | { type: "output"; terminalId: string; bytes: Uint8Array }
export type TerminalDisplayBuffer = {
  snapshot(): readonly TerminalInfo[]
  subscribe(listener: (event: TerminalDisplayEvent) => void): () => void
}
export type MutableTerminalDisplayBuffer = TerminalDisplayBuffer & { push(event: TerminalDisplayEvent): void }
