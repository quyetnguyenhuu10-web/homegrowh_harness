import type {
  ChatContextUsage, ChatRenderItem, ChatRenderBufferChange,
  ChatRenderBufferMutation, ChatPageResponse, MutableChatActivityBuffer,
  MutableChatContextUsageBuffer, MutableChatRenderBuffer, Observable,
} from "./types.js"

function observable<T>(initial: T): Observable<T> & { set(value: T): void } {
  let current = initial
  const listeners = new Set<(value: T) => void>()
  return {
    value: () => current,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    set(value) {
      if (Object.is(value, current)) return
      current = value
      for (const listener of listeners) listener(current)
    },
  }
}

export const createChatActivityBuffer = (initial = ""): MutableChatActivityBuffer => observable(initial)
export function createChatContextUsageBuffer(initial: ChatContextUsage): MutableChatContextUsageBuffer {
  const source = observable(initial)
  return {
    ...source,
    set(next) {
      if (source.value().used === next.used && source.value().limit === next.limit) return
      source.set(next)
    },
  }
}

export function createChatRenderBuffer(initial: readonly ChatRenderItem[] = []): MutableChatRenderBuffer {
  const items = [...initial]
  const listeners = new Set<(change: ChatRenderBufferChange) => void>()
  const publish = (change: ChatRenderBufferChange) => { for (const listener of listeners) listener(change) }
  const apply = (change: ChatRenderBufferMutation): boolean => {
    switch (change.type) {
      case "append": items.push(...change.items); return change.items.length > 0
      case "prepend": items.unshift(...change.items); return change.items.length > 0
      case "update": {
        const index = items.findIndex((item) => item.id === change.id)
        if (index < 0) return false
        items[index] = change.item
        return true
      }
      case "trim_start": {
        const count = Math.max(0, Math.min(items.length, Math.floor(change.count)))
        if (!count) return false
        items.splice(0, count); return true
      }
      case "trim_end": {
        const count = Math.max(0, Math.min(items.length, Math.floor(change.count)))
        if (!count) return false
        items.splice(items.length - count, count); return true
      }
      case "clear": {
        if (!items.length) return false
        items.length = 0; return true
      }
    }
  }
  return {
    snapshot: () => [...items],
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    push(item) {
      if (item.type === "error_banner") publish({ type: "error_banner", item })
      else { items.push(item); publish({ type: "append", items: [item] }) }
    },
    append(next, response) { items.push(...next); publish({ type: "append", items: next, response }) },
    prepend(next, response) { items.unshift(...next); publish({ type: "prepend", items: next, response }) },
    update(id, item) {
      if (!apply({ type: "update", id, item })) return false
      publish({ type: "update", id, item }); return true
    },
    trimStart(count) {
      const resolved = Math.max(0, Math.min(items.length, Math.floor(count)))
      if (!resolved) return
      apply({ type: "trim_start", count: resolved })
      publish({ type: "trim_start", count: resolved })
    },
    trimEnd(count) {
      const resolved = Math.max(0, Math.min(items.length, Math.floor(count)))
      if (!resolved) return
      apply({ type: "trim_end", count: resolved })
      publish({ type: "trim_end", count: resolved })
    },
    batch(mutations, direction, response) {
      let changed = false
      for (const mutation of mutations) changed = apply(mutation) || changed
      if (changed || response) publish({ type: "batch", mutations, direction, response })
    },
    clear() { if (apply({ type: "clear" })) publish({ type: "clear" }) },
  }
}
