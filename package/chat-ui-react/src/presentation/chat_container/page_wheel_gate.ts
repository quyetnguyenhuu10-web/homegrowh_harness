/** Browser wheel events continue after the physical input ends (trackpad
 * momentum, Chromium coalescing, and late non-cancelable events). A page
 * transaction claims the page-request gesture that reached its edge. This
 * gate only suppresses duplicate page requests; it never owns scroll movement.
 *
 * The only timeout-like value here is an inter-event idle gap used to
 * distinguish a NEW reader gesture. It never unlocks an in-flight RPC.
 * Times are monotonic WheelEvent.timeStamp, so this is deterministic to test.
 */
export const PAGE_WHEEL_IDLE_GAP_MS = 260
export const PAGE_WHEEL_COMMIT_GUARD_MS = 260

export function createPageWheelGate() {
  let phase: "ready" | "loading" | "settling" = "ready"
  let lastWheelAt = Number.NEGATIVE_INFINITY
  let committedAt = Number.NEGATIVE_INFINITY
  return {
    phase: () => phase,
    holdsRequests: () => phase !== "ready",
    /** Returns true when this gesture must not issue another page request.
     * Reader wheel, keyboard and scrollbar movement remain unrestricted. */
    wheel(at: number): boolean {
      // A long React commit can block the main thread, causing wheel events
      // from ONE continuous physical gesture to be delivered with a large
      // timestamp gap. That gap alone is not proof of fresh reader input.
      // Require the commit to have been visible for a full quiet interval as
      // well; a delayed event immediately after commit remains stale.
      const fresh = at - lastWheelAt >= PAGE_WHEEL_IDLE_GAP_MS
        && at - committedAt >= PAGE_WHEEL_COMMIT_GUARD_MS
      lastWheelAt = at
      if (phase === "loading") return true
      if (phase === "settling") {
        if (!fresh) return true
        phase = "ready"
      }
      return false
    },
    request() { phase = "loading"; committedAt = Number.NEGATIVE_INFINITY },
    settled(at: number) {
      if (phase === "loading") {
        committedAt = at
        phase = "settling"
      }
    },
    /** A newly pressed scrollbar/touch or non-repeating paging key is a
     * separate deliberate action, not momentum of the previous wheel. */
    freshInput() {
      if (phase === "settling") phase = "ready"
      return phase === "ready"
    },
  }
}
