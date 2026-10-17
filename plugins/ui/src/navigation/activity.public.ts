/** Presentation state fed by Host lifecycle events, independent of selection. */
export type ConversationActivityEvent = {
  conversationId: string
  sendId: string
  status: "running" | "completed" | "failed"
}
export type ConversationActivityState = {
  revision(this: void): number
  subscribe(this: void, listener: () => void): () => void
  observe(this: void, event: ConversationActivityEvent): void
  isRunning(this: void, conversationId: string): boolean
}
export function createConversationActivityState(): ConversationActivityState {
  const sends = new Map<string, Map<string, ConversationActivityEvent["status"]>>()
  const listeners = new Set<() => void>()
  let revision = 0
  return {
    revision: () => revision,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    observe(event) {
      const conversation = sends.get(event.conversationId) ?? new Map<string, ConversationActivityEvent["status"]>()
      const previous = conversation.get(event.sendId)
      // A delayed start/duplicate cannot resurrect a finished Send.
      if (previous === event.status || previous === "completed" || previous === "failed") return
      conversation.set(event.sendId, event.status)
      sends.set(event.conversationId, conversation)
      revision++
      for (const listener of listeners) listener()
    },
    isRunning: id => [...(sends.get(id)?.values() ?? [])].some(status => status === "running"),
  }
}
