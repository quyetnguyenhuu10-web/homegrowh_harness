import type { ChatPageDirection, ChatPageResponse } from "./types.contract.js"
import type { PageRequestOrigin, PageTransactionState } from "./page_transaction.contract.js"
export type { PageRequestOrigin, PageTransactionPhase, PageTransactionState } from "./page_transaction.contract.js"

type Latch = {
  claim(direction: ChatPageDirection, boundary: string | undefined): boolean
  mounted(older: string | undefined, newer: string | undefined): void
  left(direction: ChatPageDirection): void
  rejected(direction: ChatPageDirection): void
}
const idle: PageTransactionState = {
  phase: "idle", requestId: null, direction: null, origin: null, boundary: null,
}

/** One authoritative transaction for one mounted chat window.
 * HTTP result is matched to the request, then the React DOM commit is the
 * setup (row measurement, bounds and anchor restoration) is the only event
 * which releases its request lock. No timer is allowed to advance the
 * backend history cursor or silently release an outstanding transaction. */
export function createPageTransaction(latch: Latch) {
  let nextId = 1
  let state: PageTransactionState = idle
  const observers = new Set<(value: PageTransactionState) => void>()
  const publish = (next: PageTransactionState) => {
    state = next
    for (const callback of observers) callback(state)
  }
  const active = () => state.phase === "requested" || state.phase === "delayed"
    || state.phase === "received"
  return {
    value: () => state,
    subscribe(callback: (value: PageTransactionState) => void) {
      observers.add(callback)
      return () => observers.delete(callback)
    },
    active,
    mounted(oldest: string | undefined, newest: string | undefined) {
      latch.mounted(oldest, newest)
    },
    left(direction: ChatPageDirection) { latch.left(direction) },
    begin(direction: ChatPageDirection, boundary: string | undefined,
      hasMore: boolean, origin: PageRequestOrigin, repeat = false) {
      if (active() || !hasMore || !boundary) return null
      if (repeat) latch.left(direction)
      if (!latch.claim(direction, boundary)) return null
      const requestId = nextId++
      publish({ phase: "requested", requestId, direction, origin, boundary })
      return { type: "page" as const, requestId, direction }
    },
    match(response: ChatPageResponse) {
      return active() && state.requestId === response.requestId ? state.direction : null
    },
    received(response: ChatPageResponse): ChatPageDirection | null {
      const direction = this.match(response)
      if (!direction) return null
      if (response.rejected) {
        latch.rejected(direction)
        publish({ ...state, phase: "rejected" })
      } else publish({ ...state, phase: "received" })
      return direction
    },
    committed() {
      if (state.phase !== "received") return false
      publish({ ...state, phase: "committed" })
      return true
    },
    delayed(requestId: number) {
      if (state.phase !== "requested" || state.requestId !== requestId) return false
      publish({ ...state, phase: "delayed" })
      return true
    },
    rejected(requestId: number) {
      if (!active() || state.requestId !== requestId || !state.direction) return false
      latch.rejected(state.direction)
      publish({ ...state, phase: "rejected" })
      return true
    },
  }
}
