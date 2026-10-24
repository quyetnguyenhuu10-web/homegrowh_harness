import type { ChatPageDirection } from "./types.js"

/** Exactly one page request is allowed for each mounted edge identity.
 * A new DOM page exposes a different edge and opens a fresh opportunity;
 * returning to a previously visited page must also work. */
export function createPageBoundaryLatch() {
  const claimed: Record<ChatPageDirection, string | null> = { older: null, newer: null }
  return {
    claim(direction: ChatPageDirection, boundary: string | undefined): boolean {
      if (!boundary || claimed[direction] === boundary) return false
      claimed[direction] = boundary
      return true
    },
    mounted(oldest: string | undefined, newest: string | undefined): void {
      if (claimed.older !== oldest) claimed.older = null
      if (claimed.newer !== newest) claimed.newer = null
    },
    rejected(direction: ChatPageDirection): void { claimed[direction] = null },
  }
}
