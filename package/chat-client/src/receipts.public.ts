import type { ClientChange } from "./types.js"

export type ActivityReceipt = { conversationId: string; sendId: string;
  status: "running" | "completed" | "failed"; retractUserMessage?: boolean;
  startedAtMs?: number; prompt?: string }
export type PageReceiptRequest = { requestId: number; direction: "older" | "newer" }

/** Reconcile all conversation lifecycles without opening a history viewport.
 * The Host is authoritative; an SSE gap must not leave navigation stuck busy. */
export function applyActivitySnapshot<Receipt extends ActivityReceipt = ActivityReceipt>(value: unknown, receive: (activity: Receipt) => void,
  port: {
    object(value: unknown): value is Record<string, unknown>
    error(operation: string, message: string): unknown
  }): void {
  const { error, object } = port
  if (!Array.isArray(value) || !value.every(item => object(item)
    && typeof item.conversationId === "string" && !!item.conversationId
    && typeof item.sendId === "string" && !!item.sendId
    && (item.status === "running" || item.status === "completed" || item.status === "failed")
    && (item.retractUserMessage === undefined || typeof item.retractUserMessage === "boolean")
    && (item.startedAtMs === undefined || typeof item.startedAtMs === "number")
    && (item.prompt === undefined || typeof item.prompt === "string")))
    throw error("activity_snapshot", "Backend returned an invalid conversation lifecycle snapshot")
  for (const receipt of value as Receipt[]) receive(receipt)
}

/** The HTTP response is authoritative for one page transaction. A stale or
 * mismatched result must never modify the currently displayed history viewport.
 * The normal client render decoder validates the rows/mutations after this
 * envelope check and before applying them to the buffer. */
export function pageRpcChange<Change = ClientChange>(value: unknown, request: PageReceiptRequest): Change | null {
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
  return value as Change
}

/** Live SSE and resync may deliver the same Host error. Show it only once. */
export function deliverHostErrorOnce(
  cause: unknown, noticeId: string | undefined, seen: Set<string>, report: (cause: unknown) => void,
): void {
  if (noticeId) {
    if (seen.has(noticeId)) return
    seen.add(noticeId)
    if (seen.size > 512) seen.delete(seen.values().next().value!)
  }
  report(cause)
}
