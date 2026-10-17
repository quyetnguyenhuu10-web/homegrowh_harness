import type { HHError } from "@hh/error-contract"
/** Process-neutral wire contract. Neither Host nor UI imports the other peer. */
export type ChatInput = { type: "send"; id: string; text: string; items: Record<string, unknown>; conversationId?: string }
export type ChatPageRequest = { type: "page"; requestId: number; direction: "older" | "newer" }
export type ChatPageResponse = { requestId: number; hasMore: boolean; hasOlder?: boolean; hasNewer?: boolean }
export type Lifecycle = { status: "running" | "completed"; startedAtMs: number; finishedAtMs?: number }
export type ChatRenderItem =
  | { id?: string; type: "user"; inputId?: string; content: string }
  | { id?: string; type: "reply"; content: string; streamId?: string; tokenStream?: { ownerId: string; frame: number } }
  | { id?: string; type: "thinking"; content: string; streamId?: string; seconds?: number; lifecycle?: Lifecycle; tokenStream?: { ownerId: string; frame: number } }
  | { id?: string; type: "tool"; name: string; callId?: string; payload: Record<string, unknown>; lifecycle?: Lifecycle }
export type ChatRenderBufferMutation =
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[] }
  | { type: "update"; id: string; item: ChatRenderItem }
  | { type: "trim_start" | "trim_end"; count: number } | { type: "clear" }
export type ChatRenderBufferChange = ChatRenderBufferMutation
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[]; response?: ChatPageResponse }
  | { type: "batch"; mutations: readonly ChatRenderBufferMutation[]; direction?: "older" | "newer"; response?: ChatPageResponse }
  | { type: "error_banner"; item: { type: "error_banner"; summary: string; raw: string; status: "error" | "warning" | "waring" | "success" } }
export type ConversationActivityEvent = { conversationId: string; sendId: string; status: "running" | "completed" | "failed" }
export type ModelMenuItem = { model_id: string; name: string; provider: string; context_limit?: number }

export const HOST_ADDRESS = "desktop.host.requests"
export const UI_ADDRESS = "desktop.ui.events"
export type Conversation = { id: string; repositoryPath: string; title: string }
export type Model = ModelMenuItem & { reasoning_efforts: string[]; reasoning_effort?: string }
export type Access = { id: string; filesystem_access: "read_write"; network_access: "none" | "internet_client" }
export type Bootstrap = { conversations: Conversation[]; models: Model[]; accessOptions: Access[];
  selectedId: string; activeModelId: string; activeSends: ConversationActivityEvent[] }
export type DesktopRequest =
  | { method: "bootstrap" | "shutdown" }
  | { method: "open"; conversationId: string; viewId: string }
  | { method: "create"; repositoryPath: string }
  | { method: "send"; input: ChatInput }
  | { method: "page"; conversationId: string; viewId: string; page: ChatPageRequest }
export type HostEvent =
  | { type: "render"; conversationId: string; viewId: string; change: ChatRenderBufferChange }
  | { type: "activity"; activity: ConversationActivityEvent }
  | { type: "status"; conversationId: string; text: string }
  | { type: "catalog"; conversations: Conversation[] }
  | { type: "error"; conversationId?: string; error: HHError }
export type Result<T = unknown> = { value: T; error: null } | { value: null; error: HHError }
export type RequestEnvelope = { version: 1; id: string; request: DesktopRequest }
export type UiEnvelope = { version: 1; id: string; result: Result } | { version: 1; event: HostEvent }
export type DesktopBridge = {
  request(request: DesktopRequest): Promise<Result>
  subscribe(listener: (event: HostEvent) => void): () => void
  chooseRepository(): Promise<string | null>
  copyText(text: string): Promise<Result<true>>
}
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function error(operation: string, message: string, data: unknown[] = []): HHError {
  return { source: "desktop", operation, type: "protocol_error", message, data, causes: [] }
}
export function isRequest(value: unknown): value is DesktopRequest {
  if (!object(value)) return false
  if (value.method === "bootstrap" || value.method === "shutdown") return true
  if (value.method === "create") return typeof value.repositoryPath === "string" && !!value.repositoryPath
  if (value.method === "send") {
    const input = value.input
    return object(input) && input.type === "send" && typeof input.id === "string" && !!input.id
      && typeof input.conversationId === "string" && !!input.conversationId
      && typeof input.text === "string" && !!input.text.trim() && object(input.items)
      && typeof input.items.model_id === "string" && typeof input.items.access === "string"
  }
  if (typeof value.conversationId !== "string" || !value.conversationId) return false
  if (typeof value.viewId !== "string" || !value.viewId) return false
  if (value.method === "open") return true
  return value.method === "page" && object(value.page) && value.page.type === "page"
    && typeof value.page.requestId === "number" && Number.isSafeInteger(value.page.requestId)
    && (value.page.direction === "older" || value.page.direction === "newer")
}
/** Trusted producer still crosses a process boundary; reject malformed row envelopes. */
export function isRenderItem(value: unknown): value is ChatRenderItem {
  if (!object(value) || typeof value.id !== "string" || !value.id) return false
  return value.type === "tool" ? typeof value.name === "string" && object(value.payload)
    : (value.type === "user" || value.type === "reply" || value.type === "thinking") && typeof value.content === "string"
}
export function encodeWire(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "bigint" ? String(entry)
      : entry instanceof Uint8Array ? { $bytes: Array.from(entry) } : entry))
}
export function decodeWire(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  return JSON.parse(text, (_key, entry: unknown) => {
    if (object(entry) && Object.keys(entry).length === 1 && Array.isArray(entry.$bytes)
      && entry.$bytes.every((n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 256))
      return Uint8Array.from(entry.$bytes)
    return entry
  })
}
