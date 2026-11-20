/** The parent Host owns navigation and Session receipts, not the native
 * child's transcript. Keep a tiny synchronous gate in the SSE delivery path:
 * while the guest owns presentation, never reconcile row payloads in Host.
 * A failed Host grant restores the original projection via one full resync. */
export function createPrimaryProjection(initialOffloaded: boolean) {
  let offloaded = initialOffloaded
  let recovery = false
  return {
    offloaded: () => offloaded,
    acceptsRender: () => !offloaded,
    update(nextOffloaded: boolean) {
      if (offloaded && !nextOffloaded) recovery = true
      else if (nextOffloaded) recovery = false
      offloaded = nextOffloaded
    },
    consumeRecovery() {
      if (offloaded || !recovery) return false
      recovery = false
      return true
    },
  }
}
