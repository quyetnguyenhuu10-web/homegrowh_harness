import type { ClientChange as ChatRenderBufferChange } from "./types.js"

/** The backend's initial open() always sends an authoritative window reset,
 * including an empty append for a genuinely new conversation. Incremental
 * streaming updates are NOT evidence that historical paging has finished. */
function initialWindow(change: ChatRenderBufferChange): boolean {
  if (change.type !== "batch") return false
  if (change.response && (change.response.rejected || change.response.requestId !== 0)) return false
  return change.mutations.some(mutation => mutation.type === "clear")
    && change.mutations.some(mutation => mutation.type === "append")
}

/** Renderer-only readiness handshake. HTTP open completion and SSE history
 * delivery are independent: only the actual render/resync can unblock the
 * empty-state UI. Stale messages cannot acknowledge another view. */
export function createHistoryReadiness() {
  let waiting: string | null = null
  return {
    begin(viewId: string) { waiting = viewId },
    waitingFor(viewId: string) { return waiting === viewId },
    acceptRender(viewId: string, change: ChatRenderBufferChange): boolean {
      if (waiting !== viewId || !initialWindow(change)) return false
      waiting = null
      return true
    },
    acceptResync(viewId: string): boolean {
      if (waiting !== viewId) return false
      waiting = null
      return true
    },
    reset() { waiting = null },
  }
}
