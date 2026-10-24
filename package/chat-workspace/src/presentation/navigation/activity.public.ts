/** Presentation state fed by Host lifecycle events, independent of selection. */
export type ConversationActivityEvent = {
  conversationId: string
  sendId: string
  status: "running" | "completed" | "failed"
  startedAtMs?: number
  prompt?: string
}
export type ActiveConversationSession = { sendId: string; startedAtMs: number; prompt: string }
export type ConversationActivityState = {
  revision(this: void): number
  subscribe(this: void, listener: () => void): () => void
  observe(this: void, event: ConversationActivityEvent): void
  isRunning(this: void, conversationId: string): boolean
  running(this: void, conversationId: string): ActiveConversationSession | null
  forget(this: void, conversationId: string): void
}
export function createConversationActivityState(): ConversationActivityState {
  const sends = new Map<string, Map<string, ConversationActivityEvent>>()
  const listeners = new Set<() => void>()
  let revision = 0
  return {
    revision: () => revision,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    observe(event) {
      const conversation = sends.get(event.conversationId) ?? new Map<string, ConversationActivityEvent>()
      const previous = conversation.get(event.sendId)
      // A delayed start/duplicate cannot resurrect a finished Send.
      if (previous?.status === "completed" || previous?.status === "failed") return
      if (previous?.status === event.status && previous.startedAtMs === event.startedAtMs
        && previous.prompt === event.prompt) return
      conversation.set(event.sendId, event)
      sends.set(event.conversationId, conversation)
      revision++
      for (const listener of listeners) listener()
    },
    isRunning: id => [...(sends.get(id)?.values() ?? [])].some(event => event.status === "running"),
    running(id) {
      const active = [...(sends.get(id)?.values() ?? [])].find(event => event.status === "running")
      return active && typeof active.startedAtMs === "number" && typeof active.prompt === "string"
        ? { sendId: active.sendId, startedAtMs: active.startedAtMs, prompt: active.prompt } : null
    },
    forget(conversationId) {
      if (!sends.delete(conversationId)) return
      revision++
      for (const listener of listeners) listener()
    },
  }
}
