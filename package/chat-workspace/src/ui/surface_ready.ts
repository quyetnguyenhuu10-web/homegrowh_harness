/** Host readiness means a valid isolated renderer committed a visible
 * conversation skeleton or viewport. It does NOT mean history, model, or
 * backend bootstrap completed. Broken imports never commit this marker. */
export function hasCommittedIsolatedSurface(root: Element | null): boolean {
  return !!root?.isConnected && !!root.querySelector(
    ".hh-chat-skeleton, .hh-chat-container, .hh-loading-error")
}
