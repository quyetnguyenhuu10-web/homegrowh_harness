import type {
  ChatContextUsage,
  ChatRenderBufferChange,
  ChatRenderBufferMutation,
  ChatRenderItem,
  MutableChatActivityBuffer,
  MutableChatContextUsageBuffer,
  MutableChatRenderBuffer,
} from "./types.js"

export function createChatActivityBuffer(initial = ""): MutableChatActivityBuffer {
  let current = initial
  const listeners = new Set<(value: string) => void>()
  return {
    value() {
      return current
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(value) {
      if (current === value) return
      current = value
      for (const listener of listeners) listener(current)
    },
  }
}

export function createChatContextUsageBuffer(initial: ChatContextUsage): MutableChatContextUsageBuffer {
  let current = initial
  const listeners = new Set<(value: ChatContextUsage) => void>()
  return {
    value() {
      return current
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(value) {
      if (current.used === value.used && current.limit === value.limit) return
      current = value
      for (const listener of listeners) listener(current)
    },
  }
}

export function createChatRenderBuffer(
  initial: readonly ChatRenderItem[] = [],
): MutableChatRenderBuffer {
  const items = [...initial]
  const listeners = new Set<(change: ChatRenderBufferChange) => void>()

  const publish = (change: ChatRenderBufferChange) => {
    for (const listener of listeners) listener(change)
  }

  const applyMutation = (mutation: ChatRenderBufferMutation): boolean => {
    switch (mutation.type) {
      case "append":
        items.push(...mutation.items)
        return mutation.items.length > 0
      case "prepend":
        items.unshift(...mutation.items)
        return mutation.items.length > 0
      case "update": {
        const index = items.findIndex((entry) => entry.id === mutation.id)
        if (index < 0) return false
        items[index] = mutation.item
        return true
      }
      case "trim_start": {
        const count = Math.max(0, Math.min(items.length, Math.floor(mutation.count)))
        if (count === 0) return false
        items.splice(0, count)
        return true
      }
      case "trim_end": {
        const count = Math.max(0, Math.min(items.length, Math.floor(mutation.count)))
        if (count === 0) return false
        items.splice(items.length - count, count)
        return true
      }
      case "clear":
        if (items.length === 0) return false
        items.length = 0
        return true
    }
    return false
  }

  return {
    snapshot() {
      return items
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    push(item) {
      if (item.type === "error_banner") {
        publish({ type: "error_banner", item })
        return
      }
      items.push(item)
      publish({ type: "append", items: [item] })
    },
    append(next, response) {
      items.push(...next)
      publish({ type: "append", items: next, response })
    },
    prepend(next, response) {
      items.unshift(...next)
      publish({ type: "prepend", items: next, response })
    },
    update(id, item) {
      if (!applyMutation({ type: "update", id, item })) return false
      publish({ type: "update", id, item })
      return true
    },
    trimStart(count) {
      const resolved = Math.max(0, Math.min(items.length, Math.floor(count)))
      if (resolved === 0) return
      applyMutation({ type: "trim_start", count: resolved })
      publish({ type: "trim_start", count: resolved })
    },
    trimEnd(count) {
      const resolved = Math.max(0, Math.min(items.length, Math.floor(count)))
      if (resolved === 0) return
      applyMutation({ type: "trim_end", count: resolved })
      publish({ type: "trim_end", count: resolved })
    },
    batch(mutations, direction, response) {
      let changed = false
      for (const mutation of mutations) {
        if (applyMutation(mutation)) changed = true
      }
      if (!changed && response === undefined) return
      publish({ type: "batch", mutations, direction, response })
    },
    clear() {
      if (!applyMutation({ type: "clear" })) return
      publish({ type: "clear" })
    },
  }
}
