import type {
  ChatContextUsage, ChatRenderItem, ChatRenderBufferChange,
  ChatRenderBufferMutation, MutableChatActivityBuffer,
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
  const items: ChatRenderItem[] = []
  const listeners = new Set<(change: ChatRenderBufferChange) => void>()
  let retained: ReadonlyMap<string, ChatRenderItem> | undefined
  const publish = (change: ChatRenderBufferChange) => { for (const listener of listeners) listener(change) }
  // Identity belongs to the producer; reconciliation belongs to this UI buffer.
  // Preserve the existing object (and mounted DOM) when a snapshot repeats it.
  const equal = (left: unknown, right: unknown): boolean => {
    if (Object.is(left, right)) return true
    if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false
    if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((value: unknown, index) => equal(value, right[index]))
    const a: Record<string, unknown> = Object.fromEntries(Object.entries(left))
    const b: Record<string, unknown> = Object.fromEntries(Object.entries(right))
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]))
  }
  const merge = (next: readonly ChatRenderItem[], direction: "append" | "prepend"): ChatRenderBufferMutation[] => {
    const mutations: ChatRenderBufferMutation[] = []
    const inserted: ChatRenderItem[] = []
    for (const item of next) {
      const index = item.id ? items.findIndex(row => row.id === item.id) : -1
      if (index >= 0 && item.id) {
        if (!equal(items[index], item)) {
          items[index] = item
          mutations.push({ type: "update", id: item.id, item })
        }
      } else {
        const duplicate = item.id ? inserted.findIndex(row => row.id === item.id) : -1
        if (duplicate >= 0) inserted[duplicate] = item
        else {
          const previous = item.id ? retained?.get(item.id) : undefined
          inserted.push(previous && equal(previous, item) ? previous : item)
        }
      }
    }
    if (inserted.length) {
      if (direction === "append") items.push(...inserted)
      else items.unshift(...inserted)
      mutations.push({ type: direction, items: inserted })
    }
    return mutations
  }
  merge(initial, "append")
  const apply = (change: ChatRenderBufferMutation): boolean => {
    switch (change.type) {
      case "append": case "prepend": return merge(change.items, change.type).length > 0
      case "update": {
        const index = items.findIndex((item) => item.id === change.id)
        if (index < 0) return false
        if (equal(items[index], change.item)) return false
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
    return false
  }
  const insert = (next: readonly ChatRenderItem[], direction: "append" | "prepend", response?: Parameters<MutableChatRenderBuffer["append"]>[1]) => {
    const mutations = merge(next, direction)
    if (mutations.length === 1 && mutations[0]?.type === direction) publish({ type: direction, items: mutations[0].items, response })
    else if (mutations.length || response) publish({ type: "batch", mutations, direction: response ? direction === "prepend" ? "older" : "newer" : undefined, response })
  }
  return {
    snapshot: () => [...items],
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    push(item) {
      if (item.type === "error_banner") publish({ type: "error_banner", item })
      else insert([item], "append")
    },
    append(next, response) { insert(next, "append", response) },
    prepend(next, response) { insert(next, "prepend", response) },
    update(id, item) {
      const exists = items.some(row => row.id === id)
      if (!apply({ type: "update", id, item })) return exists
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
      const effective: ChatRenderBufferMutation[] = []
      retained = new Map(items.flatMap(item => item.id ? [[item.id, item] as const] : []))
      try { for (const mutation of mutations) {
          if (mutation.type === "append" || mutation.type === "prepend") effective.push(...merge(mutation.items, mutation.type))
          else if (apply(mutation)) effective.push(mutation)
        }
      } finally { retained = undefined }
      if (effective.length || response) publish({ type: "batch", mutations: effective, direction, response })
    },
    clear() { if (apply({ type: "clear" })) publish({ type: "clear" }) },
  }
}
