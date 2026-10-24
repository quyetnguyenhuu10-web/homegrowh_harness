/**
 * Public presentation-only tool contract. UI renderers consume these payloads;
 * the producer (Session/Host) retains ownership of domain data and execution.
 * This file imports no renderer implementations.
 */
export type CancelRenderPayload =
  | { status: "running" }
  | { status: "completed" }
  | { status: "failed"; error?: unknown }

export type TerminalRenderPayload = {
  action: string
  arguments: Record<string, unknown>
  result: Record<string, unknown> | null
  success: boolean
  failureMessage?: string
  /** Original structured tool error, shown only inside the expanded bubble. */
  error?: unknown
  /** UI lifecycle flag; only handle-owned active tools set this. */
  status?: "running" | "completed"
  /** Historical/restored duration. Live handle-managed rows use UI lifecycle timestamps. */
  seconds?: number
  /** Host's bounded, cumulative ANSI PTY bytes. UI renders fresh suffixes in an embedded terminal. */
  stream?: { ansiBase64: string; completed: boolean }
  /** Presentation-only per-command child of a TerminalRun batch. Its PTY stream
   * is already routed by commandId; do not send legacy terminal-wide input. */
  commandView?: boolean
  /** TerminalRun batch: one output stream per native command identity, in command order.
   * Historical TerminalWrite batches use the same stored projection. */
  streams?: { index: number; terminalId: string; commandId: number; ansiBase64: string; completed: boolean }[]
}

/** Computer Use V2 presents results only; OS interaction remains Session-owned. */
type ComputerResultBase = { success: boolean; failureMessage?: string; error?: { message: string } }
export type ComputerSessionPayload = ComputerResultBase & { active: boolean }
export type ComputerUsePayload = ComputerResultBase & { window: string; target: string; action: string }
export type ComputerScreenshotPayload = ComputerResultBase & {
  window: string
  /** Desktop projects the persisted input_image part into a renderable source.
   * Other clients may supply metadata only, in which case no image is shown. */
  image: { mime: string; width: number; height: number; src?: string } | null
}
type ComputerElement = {
  index: number; name: string; controlType: number; enabled: boolean; offscreen: boolean
}
type ComputerWindow = {
  window: string; title: string; processId: number; foreground: boolean; visible: boolean
}
export type ComputerGetWindowPayload = ComputerResultBase & {
  window: string; info: {
    title: string; processId: number; className: string; x: number; y: number
    width: number; height: number; foreground: boolean; minimized: boolean; maximized: boolean
  } | null
  elements: ComputerElement[]; truncated: boolean
}
export type ComputerListElementsPayload = ComputerResultBase & {
  window: string; elements: ComputerElement[]; truncated: boolean
}
export type ComputerScanWindowsPayload = ComputerResultBase & { windows: ComputerWindow[] }
export type ComputerActionToolName =
  | "ComputerMovePoint" | "ComputerLeftClickPoint" | "ComputerRightClickPoint"
  | "ComputerDoubleClickPoint" | "ComputerScrollPoint" | "ComputerTypeTextPoint"
  | "ComputerPressKeyPoint" | "ComputerDragPoint"
  | "ComputerMoveElement" | "ComputerLeftClickElement" | "ComputerRightClickElement"
  | "ComputerDoubleClickElement" | "ComputerScrollElement" | "ComputerTypeTextElement"
  | "ComputerPressKeyElement" | "ComputerDragElement"

export type GlobResult = { title: string; metadata: { count: number; truncated: boolean }; output: string }
export type GrepResult = { title: string; metadata: { matches: number; truncated: boolean }; output: string }
export type WebAction = "search" | "fetch"
export type WebSearchResult = { title: string; url: string; snippet: string; engine: "duckduckgo" | "bing" | "google" }
export type WebSearchResponse = { action: "search"; query: string; engine: string; engines: string[]; results: WebSearchResult[] }
export type WebFetchResponse = { action: "fetch"; url: string; finalUrl: string; title: string | null; mime: string; bytes: number; format: string; content: string; links: { text: string; url: string }[] }
export type WebResult = WebSearchResponse | WebFetchResponse
/** Render-ready image data. Image bytes must be exposed as a URL or data URL by the producer. */
export type ViewImagePayload =
  | { src: string; alt?: string }
  | {
    /** Legacy tool projection. An asset ID alone does not resolve image bytes in the UI. */
    source: string; sourceKind: "path" | "url"
    image: { asset_id: string; mime_type: string; size_bytes: number } | null
    success: boolean; failureMessage?: string
    src?: string; alt?: string
  }
export type TodoTask = { content: string; status: "pending" | "in_progress" | "completed" | "cancelled"; priority: "high" | "medium" | "low" }
/** UI accepts the requested runing/finish states alongside the existing Host statuses. */
export type SummaryPayload =
  | { status: "running" | "runing"; startedAtMs?: number; seconds?: number }
  | { status: "finish" | "completed"; seconds?: number }
export type ShellRenderPayload = {
  command: string
  /** An empty output is valid while the process is running. */
  output?: string
  /** Accepted from older callers but never displayed. */
  description?: string
  /** Restored duration; live rows derive this from their handle lifecycle. */
  seconds?: number
  status?: "running" | "completed"
}
export type McpRenderPayload = {
  mcpName: string
  /** Exact MCP tool-result content as delivered by Session, not normalized value/error. */
  rawResult: string | null
}

type RendererPayloadMap = {
  mcp: McpRenderPayload
  cancel: CancelRenderPayload
  read: {
    path?: string; filePath?: string; start?: number; offset?: number; limit?: number
    reads?: { filePath: string; offset?: number; limit?: number }[]
    results?: { filePath: string; ok: boolean }[]
    /** Legacy producer fields are accepted but never affect read presentation. */
    status?: "running" | "finish" | "completed"
    output?: string; success?: boolean; failureMessage?: string
  }
  shell: ShellRenderPayload
  write: {
    content?: string; path?: string; success?: boolean; failureMessage?: string
    writes?: { filePath: string; content: string }[]
    results?: { filePath: string; ok: boolean }[]
    successfulWrites?: { index: number; result: { filePath: string; ok: boolean } }[]
  }
  edit: { oldContent?: string; newContent?: string; path: string; success?: boolean; startLine?: number; context?: number; failureMessage?: string }
  glob: { pattern: string; path: string; success: boolean; result: GlobResult | null; failureMessage?: string }
  grep: { pattern: string; path: string; include: string[]; success: boolean; result: GrepResult | null; failureMessage?: string }
  web: { action: WebAction; target: string; success: boolean; result: WebResult | null; failureMessage?: string }
  todo_write: { todos: TodoTask[]; success: boolean; failureMessage?: string }
  summary: SummaryPayload
}
export type RenderToolPayloadMap = RendererPayloadMap & Record<ComputerActionToolName, ComputerUsePayload> & {
  ComputerRegisterSession: ComputerSessionPayload
  ComputerCancelSession: ComputerSessionPayload
  ComputerScanWindows: ComputerScanWindowsPayload
  ComputerScreenshotWindow: ComputerScreenshotPayload
  ComputerGetWindow: ComputerGetWindowPayload
  ComputerListElements: ComputerListElementsPayload
  Shell: RendererPayloadMap["shell"]
  view_image: ViewImagePayload
  Terminal: TerminalRenderPayload
  TerminalRun: TerminalRenderPayload
  TerminalInput: TerminalRenderPayload
  /** Historical rows only; new terminal commands are always TerminalRun. */
  TerminalWrite: TerminalRenderPayload
  TerminalManager: TerminalRenderPayload
  TerminalKill: TerminalRenderPayload
  RequestWorkspaceAccess: {
    path: string
    /** Host DSL projects result.value.status into decision after tool completion. */
    decision?: "approved" | "denied"
    status?: "running" | "completed" | "failed" | "approved" | "denied"
    success?: boolean
    reason?: string
  }
  ExtensionDeploy: { extensionId: string; install: boolean; decision?: string; hostResult?: Record<string, unknown>;
    hostError?: Record<string, unknown>;
    success?: boolean; failureMessage?: string }
  ExtensionOpen: { extensionId: string; hostResult?: Record<string, unknown>;
    hostError?: Record<string, unknown>;
    success?: boolean; failureMessage?: string }
  ExtensionList: { hostResult?: unknown[]; hostError?: Record<string, unknown>;
    success?: boolean; failureMessage?: string }
  edit_file: RendererPayloadMap["edit"] | {
    edits: { path: string; oldContent: string; newContent: string }[]
    results?: { path: string; ok: boolean }[]
    successfulEdits?: { index: number; result: { path: string; ok: boolean } }[]
    success?: boolean; failureMessage?: string
  }
  webfetch: RendererPayloadMap["web"]
  todowrite: RendererPayloadMap["todo_write"]
}
export type RenderToolName = keyof RenderToolPayloadMap
