import type { ChatPageRequest, ChatRenderBufferChange } from "@hh/desktop-protocol/types"

/** The HTTP response is authoritative for one page transaction. A stale or
 * mismatched result must never modify the currently displayed history window.
 * The normal client render decoder validates the rows/mutations after this
 * envelope check and before applying them to the buffer. */
export function pageRpcChange(value: unknown, request: ChatPageRequest): ChatRenderBufferChange | null {
  if (value === false) return null // Host rejected a busy or replaced view.
  if (!value || typeof value !== "object") throw Error("Page RPC did not return a render change")
  const change = value as Partial<{ type: string; direction: string;
    mutations: unknown; response: { requestId?: unknown; hasMore?: unknown; hasOlder?: unknown; hasNewer?: unknown } }>
  if (change.type !== "batch" || change.direction !== request.direction
    || !Array.isArray(change.mutations) || !change.response
    || change.response.requestId !== request.requestId
    || typeof change.response.hasMore !== "boolean"
    || typeof change.response.hasOlder !== "boolean"
    || typeof change.response.hasNewer !== "boolean") {
    throw Error("Page RPC response does not match its requestId, direction or page receipt")
  }
  return value as ChatRenderBufferChange
}
