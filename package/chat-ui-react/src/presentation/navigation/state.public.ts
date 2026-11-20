/** The UI owns its current conversation selection; the caller owns persistence. */

import type { ConversationSelection, ConversationNavigationState } from "./state.contract.js";
export type { ConversationSelection } from "./state.contract.js";

export type { ConversationNavigationState } from "./state.contract.js";

export function createConversationNavigationState(
  initialConversationId: string | null = null, initialRepositoryPath: string | null = null,
): ConversationNavigationState {
  let current: ConversationSelection = { conversationId: initialConversationId, repositoryPath: initialRepositoryPath }
  const listeners = new Set<() => void>()
  const pendingCreations = new Set<string>()
  const key = (path: string) => path.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase()
  return {
    snapshot: () => current,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    open(conversationId, repositoryPath) {
      if (conversationId !== null && !conversationId.trim()) throw Error("Conversation ID must not be empty")
      if (conversationId === null && repositoryPath !== null)
        throw Error("An unselected conversation cannot own a repository")
      if (current.conversationId === conversationId && current.repositoryPath === repositoryPath) return
      current = { conversationId, repositoryPath }
      for (const listener of listeners) listener()
    },
    requestMissingConversations(repositories, request) {
      const empty = new Set(repositories.filter(repo => !repo.hasConversations).map(repo => key(repo.path)))
      for (const path of pendingCreations) {
        if (!empty.has(path)) pendingCreations.delete(path)
      }
      for (const repo of repositories) {
        const path = key(repo.path)
        if (!empty.has(path) || pendingCreations.has(path)) continue
        pendingCreations.add(path)
        try { request(repo.path) }
        catch (cause) { pendingCreations.delete(path); throw cause }
      }
    },
    clearPendingCreation(repositoryPath) { pendingCreations.delete(key(repositoryPath)) },
  }
}

/** Bind the selected ID at the moment an outward request is dispatched. */
export function bindConversationId<T extends object>(
  payload: T, state: ConversationNavigationState,
): T & { conversationId: string } {
  const id = state.snapshot().conversationId
  if (id === null) throw Error("Select or create a conversation before sending")
  return { ...payload, conversationId: id }
}
