/** Presentation state for local Send intent and Host lifecycle, independent of selection. */

import type { ConversationActivityEvent, ConversationActivityState } from "./activity.contract.js";
export type { ConversationActivityEvent } from "./activity.contract.js";
export type { ActiveConversationSession } from "./activity.contract.js";
export type { ConversationActivityState } from "./activity.contract.js";
export function createConversationActivityState(): ConversationActivityState {
  const sends = new Map<string, Map<string, ConversationActivityEvent>>()
  const pending = new Map<string, Map<string, object>>()
  const listeners = new Set<() => void>()
  let revision = 0
  const changed = () => {
    revision++
    for (const listener of listeners) listener()
  }
  return {
    revision: () => revision,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    observe(event) {
      const conversation = sends.get(event.conversationId) ?? new Map<string, ConversationActivityEvent>()
      const previous = conversation.get(event.sendId)
      // A delayed start/duplicate cannot resurrect a finished Send.
      if (previous?.status === "completed" || previous?.status === "failed") return
      if (previous?.status === event.status && previous.startedAtMs === event.startedAtMs
        && previous.prompt === event.prompt && previous.pauseState === event.pauseState) return
      conversation.set(event.sendId, event)
      sends.set(event.conversationId, conversation)
      pending.get(event.conversationId)?.delete(event.sendId)
      if (pending.get(event.conversationId)?.size === 0) pending.delete(event.conversationId)
      changed()
    },
    beginPending(conversationId, sendId) {
      // A late local callback must not revive an already observed Send.
      if (sends.get(conversationId)?.has(sendId)) return () => {}
      const conversation = pending.get(conversationId) ?? new Map<string, object>()
      const intent = {}
      conversation.set(sendId, intent)
      pending.set(conversationId, conversation)
      changed()
      return () => {
        if (pending.get(conversationId)?.get(sendId) !== intent) return
        conversation.delete(sendId)
        if (!conversation.size) pending.delete(conversationId)
        changed()
      }
    },
    isBusy: id => !!pending.get(id)?.size
      || [...(sends.get(id)?.values() ?? [])].some(event => event.status === "running"),
    isRunning: id => [...(sends.get(id)?.values() ?? [])].some(event => event.status === "running"),
    running(id) {
      const active = [...(sends.get(id)?.values() ?? [])].find(event => event.status === "running")
      return active && typeof active.startedAtMs === "number" && typeof active.prompt === "string"
        ? { sendId: active.sendId, startedAtMs: active.startedAtMs, prompt: active.prompt, pauseState: active.pauseState } : null
    },
    forget(conversationId) {
      const hadSends = sends.delete(conversationId)
      const hadPending = pending.delete(conversationId)
      if (hadSends || hadPending) changed()
    },
  }
}
