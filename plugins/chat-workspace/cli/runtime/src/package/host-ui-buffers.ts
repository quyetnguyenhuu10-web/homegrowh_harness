import type {
  ChatContextUsage, ChatRenderBufferChange, ChatRenderBufferMutation,
  ChatRenderItem, ChatPageDirection, ChatPageResponse, MutableChatActivityBuffer,
  MutableChatContextUsageBuffer, MutableChatRenderBuffer, MutableTerminalDisplayBuffer,
  TerminalDisplayEvent, TerminalInfo, TerminalRequest, TerminalRequestBuffer,
} from "./ui-contract.js"

export type { ChatRenderBufferChange, ChatRenderBufferMutation, MutableChatRenderBuffer,
  MutableChatActivityBuffer, MutableChatContextUsageBuffer, MutableTerminalDisplayBuffer } from "./ui-contract.js"

export function createHostChatActivityBuffer(initial = ""): MutableChatActivityBuffer {
  let current = initial
  const listeners = new Set<(value: string) => void>()
  return {
    value: () => current,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    set(value) {
      if (current === value) return
      current = value
      for (const listener of listeners) listener(current)
    },
  }
}

export function createHostChatContextUsageBuffer(initial: ChatContextUsage): MutableChatContextUsageBuffer {
  let current = initial
  const listeners = new Set<(value: ChatContextUsage) => void>()
  return {
    value: () => current,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    set(value) {
      if (current.used === value.used && current.limit === value.limit) return
      current = value
      for (const listener of listeners) listener(current)
    },
  }
}

/** Host transcript state is independent from TUI, with a complete mutation stream for Hub publishing. */
export function createHostChatRenderBuffer(initial: readonly ChatRenderItem[] = []): MutableChatRenderBuffer {
  const items = [...initial]
  const listeners = new Set<(change: ChatRenderBufferChange) => void>()
  const publish = (change: ChatRenderBufferChange) => {
    for (const listener of listeners) listener(change)
  }
  const mutate = (mutation: ChatRenderBufferMutation): boolean => {
    switch (mutation.type) {
      case "append":
        items.push(...mutation.items)
        return mutation.items.length > 0
      case "prepend":
        items.unshift(...mutation.items)
        return mutation.items.length > 0
      case "update": {
        const index = items.findIndex(item => item.id === mutation.id)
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
    throw new Error("Unsupported chat render buffer mutation")
  }
  return {
    snapshot: () => items,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    push(item) {
      if (item.type === "error_banner") { publish({ type: "error_banner", item }); return }
      items.push(item)
      publish({ type: "append", items: [item] })
    },
    append(next, response) { items.push(...next); publish({ type: "append", items: next, response }) },
    prepend(next, response) { items.unshift(...next); publish({ type: "prepend", items: next, response }) },
    update(id, item) {
      if (!mutate({ type: "update", id, item })) return false
      publish({ type: "update", id, item })
      return true
    },
    trimStart(count) {
      const resolved = Math.max(0, Math.min(items.length, Math.floor(count)))
      if (!resolved) return
      mutate({ type: "trim_start", count: resolved })
      publish({ type: "trim_start", count: resolved })
    },
    trimEnd(count) {
      const resolved = Math.max(0, Math.min(items.length, Math.floor(count)))
      if (!resolved) return
      mutate({ type: "trim_end", count: resolved })
      publish({ type: "trim_end", count: resolved })
    },
    batch(mutations, direction?: ChatPageDirection, response?: ChatPageResponse) {
      let changed = false
      for (const mutation of mutations) if (mutate(mutation)) changed = true
      if (changed || response !== undefined) publish({ type: "batch", mutations, direction, response })
    },
    clear() {
      if (!mutate({ type: "clear" })) return
      publish({ type: "clear" })
    },
  }
}

export function createHostTerminalDisplayBuffer(initial: readonly TerminalInfo[] = []): MutableTerminalDisplayBuffer {
  let terminals = [...initial]
  const listeners = new Set<(event: TerminalDisplayEvent) => void>()
  return {
    snapshot: () => terminals,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    push(event) {
      if (event.type === "replace") terminals = [...event.terminals]
      else if (event.type === "upsert") {
        const index = terminals.findIndex(item => item.terminalId === event.terminal.terminalId)
        if (index === -1) terminals = [...terminals, event.terminal]
        else terminals = terminals.map(item => item.terminalId === event.terminal.terminalId ? event.terminal : item)
      } else if (event.type === "remove") terminals = terminals.filter(item => item.terminalId !== event.terminalId)
      for (const listener of listeners) listener(event)
    },
  }
}

export function createHostTerminalRequestBuffer(
  listener?: (request: TerminalRequest) => void,
): TerminalRequestBuffer & { subscribe(callback: (request: TerminalRequest) => void): () => void } {
  const listeners = new Set<(request: TerminalRequest) => void>()
  if (listener) listeners.add(listener)
  return {
    push(request) { for (const callback of listeners) callback(request) },
    subscribe(callback) { listeners.add(callback); return () => listeners.delete(callback) },
  }
}
