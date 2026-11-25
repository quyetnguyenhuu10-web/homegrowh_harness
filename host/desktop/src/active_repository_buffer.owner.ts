import type { ActiveRepository } from "./active_repository_buffer.owner.contract.js";
export type { ActiveRepository } from "./active_repository_buffer.owner.contract.js";
type Listener = (value: ActiveRepository | null) => void
type CatalogLink = { id: string; repositoryPath: string }

/** Host-owned, event-driven snapshot. Subscribers supply their own buffer handler. */
export function createActiveRepositoryBuffer(reportListenerError: (cause: unknown) => void = cause => console.error(cause)) {
  let active: ActiveRepository | null = null
  let initialized = false
  let catalogRevision = 0
  let selectionRevision = 0
  let selected: { conversationId: string } | { draftRepositoryPath: string } | null = null
  let catalog = new Map<string, string>()
  let repositories = new Map<string, string>()
  const listeners = new Map<string, Listener>()
  // The Host-preload is sandboxed: it cannot require Node's `path` module.
  // Workspace paths arrive already absolute and resolved by Chat Workspace.
  const key = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  const publish = (next: ActiveRepository | null): boolean => {
    if (initialized && ((!active && !next) || (active && next && key(active.repositoryPath) === key(next.repositoryPath)))) {
      // Same repository, even if another conversation is selected.
      active = next
      return false
    }
    initialized = true
    active = next
    for (const listener of listeners.values()) {
      try { listener(next) } catch (cause) { reportListenerError(cause) }
    }
    return true
  }
  const project = () => {
    if (!selected) return publish(null)
    if ("conversationId" in selected) {
      const path = catalog.get(selected.conversationId)
      return publish(path ? { conversationId: selected.conversationId, repositoryPath: path } : null)
    }
    const path = repositories.get(key(selected.draftRepositoryPath))
    return publish(path ? { conversationId: null, repositoryPath: path } : null)
  }
  return {
    current: () => active,
    catalogRevision: () => catalogRevision,
    selectionRevision: () => selectionRevision,
    replaceCatalog(links: readonly CatalogLink[], paths?: readonly string[], expectedRevision?: number): boolean {
      if (expectedRevision !== undefined && expectedRevision !== catalogRevision) return false
      const next = new Map<string, string>()
      for (const link of links) {
        if (!link.id.trim() || !link.repositoryPath.trim() || next.has(link.id)) throw Error("Invalid Workspace conversation catalog")
        next.set(link.id, link.repositoryPath)
      }
      const nextRepositories = paths === undefined ? new Map(repositories) : new Map<string, string>()
      for (const path of [...(paths ?? []), ...next.values()]) {
        if (!path.trim()) throw Error("Invalid Workspace repository catalog")
        nextRepositories.set(key(path), path)
      }
      catalog = next
      repositories = nextRepositories
      ++catalogRevision
      if (selected) project()
      return true
    },
    rememberRepository(path: string) {
      if (!path.trim()) throw Error("Invalid Workspace repository receipt")
      repositories.set(key(path), path)
      ++catalogRevision
    },
    select(conversationId: string): boolean {
      if (!conversationId.trim()) throw Error("Invalid conversation selection")
      ++selectionRevision
      selected = { conversationId }
      project()
      return active?.conversationId === conversationId
    },
    selectDraft(repositoryPath: string): boolean {
      ++selectionRevision
      selected = { draftRepositoryPath: repositoryPath }
      project()
      return active !== null
    },
    clear() { ++selectionRevision; selected = null; project() },
    publish(next: ActiveRepository): boolean {
      ++selectionRevision
      return publish(next)
    },
    register(extensionId: string, listener: Listener): () => void {
      if (listeners.has(extensionId)) throw Error("Extension already registered an active-repository buffer")
      listeners.set(extensionId, listener)
      if (initialized) {
        try { listener(active) }
        catch (cause) { listeners.delete(extensionId); throw cause }
      }
      return () => { if (listeners.get(extensionId) === listener) listeners.delete(extensionId) }
    },
    unregister(extensionId: string): void { listeners.delete(extensionId) },
  }
}
