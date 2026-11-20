import type { ActiveRepository } from "./active_repository_buffer.owner.contract.js";
export type { ActiveRepository } from "./active_repository_buffer.owner.contract.js";
type Listener = (value: ActiveRepository) => void

/** Host-owned, event-driven snapshot. Subscribers supply their own buffer handler. */
export function createActiveRepositoryBuffer() {
  let active: ActiveRepository | null = null
  const listeners = new Map<string, Listener>()
  // The Host-preload is sandboxed: it cannot require Node's `path` module.
  // Workspace paths arrive already absolute and resolved by Chat Workspace.
  const key = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  return {
    current: () => active,
    publish(next: ActiveRepository): boolean {
      if (active && key(active.repositoryPath) === key(next.repositoryPath)) {
        // Same repository, even if another conversation is selected.
        active = next
        return false
      }
      active = next
      for (const listener of listeners.values()) listener(next)
      return true
    },
    register(extensionId: string, listener: Listener): () => void {
      if (listeners.has(extensionId)) throw Error("Extension already registered an active-repository buffer")
      listeners.set(extensionId, listener)
      if (active) listener(active)
      return () => { if (listeners.get(extensionId) === listener) listeners.delete(extensionId) }
    },
    unregister(extensionId: string): void { listeners.delete(extensionId) },
  }
}
