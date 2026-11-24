import type {ContextUsage, PresentationRow, RenderChange, RenderMutation, RenderBuffer, RenderBufferOptions, MutableObservable, Observable} from './types.js'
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

export const createChatActivityBuffer = (initial = ""): MutableObservable<string> => observable(initial)
export function createChatContextUsageBuffer(initial: ContextUsage): MutableObservable<ContextUsage> {
  const source = observable(initial)
  return {
    ...source,
    set(next) {
      if (source.value().used === next.used && source.value().limit === next.limit) return
      source.set(next)
    },
  }
}

export function createChatRenderBuffer<R extends PresentationRow>(initial: readonly R[] = [], options: RenderBufferOptions<R> = {}): RenderBuffer<R> {
  const reconcile = options.reconcile !== false
  const items: R[] = []
  const listeners = new Set<(change: RenderChange<R>) => void>()
  let retained: ReadonlyMap<string, R> | undefined
  // A single receipt, not a cache of previously visited pages. Preserve the
  // authoritative edges even if history arrives before the renderer mounts.
  let edges: Readonly<{ hasOlder: boolean; hasNewer: boolean }> | undefined
  const publish = (change: RenderChange<R>) => {
    const response = "response" in change ? change.response : undefined
    if (response && !response.rejected && typeof response.hasOlder === "boolean"
      && typeof response.hasNewer === "boolean")
      edges = { hasOlder: response.hasOlder, hasNewer: response.hasNewer }
    for (const listener of listeners) listener(change)
  }
  // Identity belongs to the producer; reconciliation belongs to this UI buffer.
  // Preserve the existing object (and mounted DOM) when a snapshot repeats it.
  const equal = (left: unknown, right: unknown): boolean => {
    if (Object.is(left, right)) return true
    if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false
    if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((value: unknown, index) => equal(value, right[index]))
    const a = left as Record<string, unknown>
    const b = right as Record<string, unknown>
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]))
  }
  const same = (left:R,right:R) => options.equals ? options.equals(left,right) : equal(left,right)
  const merge = (next: readonly R[], direction: "append" | "prepend"): RenderMutation<R>[] => {
    if (!reconcile) {
      if (!next.length) return []
      if (direction === 'append') items.push(...next); else items.unshift(...next)
      return [{type:direction,items:next}]
    }
    const mutations: RenderMutation<R>[] = []
    const inserted: R[] = []
    // Whole-window appends occur during native session replay. Index once,
    // rather than scanning up to 240 mounted rows for every echoed ID.
    const positions = new Map<string, number>()
    for (let i = 0; i < items.length; i++) if (items[i]?.id) positions.set(items[i]!.id!, i)
    const insertedPositions = new Map<string, number>()
    for (const item of next) {
      const index = item.id ? positions.get(item.id) : undefined
      if (index !== undefined && item.id) {
        if (!same(items[index]!, item)) {
          items[index] = item
          mutations.push({ type: "update", id: item.id, item })
        }
      } else {
        const duplicate = item.id ? insertedPositions.get(item.id) : undefined
        if (duplicate !== undefined) inserted[duplicate] = item
        else {
          const previous = item.id ? retained?.get(item.id) : undefined
          if (item.id) insertedPositions.set(item.id, inserted.length)
          inserted.push(previous && same(previous, item) ? previous : item)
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
  const apply = (change: RenderMutation<R>): boolean => {
    switch (change.type) {
      case "append": case "prepend": return merge(change.items, change.type).length > 0
      case "update": {
        const index = items.findIndex((item) => item.id === change.id)
        if (index < 0) return false
        if (reconcile && same(items[index], change.item)) return false
        items[index] = change.item
        return true
      }
      case "splice": {
        const index = Math.max(0, Math.min(items.length, Math.floor(change.index)))
        const count = Math.max(0, Math.min(items.length - index, Math.floor(change.deleteCount)))
        if (!count && !change.items.length) return false
        items.splice(index, count, ...change.items)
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
  const insert = (next: readonly R[], direction: "append" | "prepend", response?: Parameters<RenderBuffer<R>["append"]>[1]) => {
    const mutations = merge(next, direction)
    if (!reconcile) {publish({type:direction,items:next,response});return}
    if (mutations.length === 1 && mutations[0]?.type === direction) publish({ type: direction, items: mutations[0].items, response })
    else if (mutations.length || response) publish({ type: "batch", mutations, direction: response ? direction === "prepend" ? "older" : "newer" : undefined, response })
  }
  /** Full backend snapshots are input, not a command to clear the mounted UI.
   * Reconcile once by stable row ID, preserving unchanged references and only
   * publishing a changed interval plus content updates. This avoids a costly
   * clear/append, scroll-height reset, and historical tool-group remeasurement
   * on every active Session refresh. */
  const reconcileSnapshot: RenderBuffer<R>["reconcileSnapshot"] = (next, direction, response) => {
    if (!reconcile) {
      items.splice(0, items.length, ...next)
      publish({ type: "batch", mutations: [{ type: "clear" }, { type: "append", items: next }], direction, response })
      return
    }
    const positions = new Map<string, number>()
    const unique: R[] = []
    for (const row of next) {
      const existing = row.id ? positions.get(row.id) : undefined
      if (existing === undefined) {
        if (row.id) positions.set(row.id, unique.length)
        unique.push(row)
      } else unique[existing] = row
    }
    const previous = new Map<string, R>()
    for (const row of items) if (row.id) previous.set(row.id, row)
    const resolved = unique.map((row, index) => {
      const old = row.id ? previous.get(row.id) : !items[index]?.id ? items[index] : undefined
      return old && same(old, row) ? old : row
    })
    const aligned = (left: R, right: R) =>
      left.id && right.id ? left.id === right.id : !left.id && !right.id && same(left, right)
    const oldLength = items.length, newLength = resolved.length
    let prefix = 0
    while (prefix < oldLength && prefix < newLength && aligned(items[prefix]!, resolved[prefix]!)) prefix++
    let suffix = 0
    while (suffix < oldLength - prefix && suffix < newLength - prefix
      && aligned(items[oldLength - suffix - 1]!, resolved[newLength - suffix - 1]!)) suffix++
    const changes: RenderMutation<R>[] = []
    const updateRange = (start: number, end: number) => {
      for (let i = start; i < end; i++) {
        if (items[i] === resolved[i]) continue
        const item = resolved[i]!
        items[i] = item
        if (item.id) changes.push({ type: "update", id: item.id, item })
      }
    }
    updateRange(0, prefix)
    const removed = oldLength - prefix - suffix
    const added = resolved.slice(prefix, newLength - suffix)
    if (removed || added.length) {
      items.splice(prefix, removed, ...added)
      changes.push({ type: "splice", index: prefix, deleteCount: removed, items: added })
    }
    updateRange(newLength - suffix, newLength)
    if (changes.length || response !== undefined) {
      // A genuinely unrelated window (or an empty window) still requires the
      // existing scroll-height reset. Do not signal a clear when any stable ID
      // survives: those are incremental moves/patches, even across reorders.
      const unrelated = oldLength > 0 && prefix === 0 && suffix === 0
        && !resolved.some(row => row.id && previous.has(row.id))
      const mutations: RenderMutation<R>[] = unrelated
        ? newLength ? [{ type: "clear" }, { type: "append", items: resolved }] : [{ type: "clear" }]
        : changes
      publish({ type: "batch", mutations, direction, response })
    }
  }
  return {
    snapshot: () => options.snapshot === "live" ? items : [...items],
    historyEdges: () => edges,
    reconcileSnapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    push(item) {
      if (item.type === "error_banner") publish({ type: "error_banner", item: item as import("./types.js").ErrorBanner })
      else insert([item as R], "append")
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
      const effective: RenderMutation<R>[] = []
      retained = new Map(items.flatMap(item => item.id ? [[item.id, item] as const] : []))
      try { for (const mutation of mutations) {
          if (mutation.type === "append" || mutation.type === "prepend") effective.push(...merge(mutation.items, mutation.type))
          else if (apply(mutation)) effective.push(mutation)
        }
      } finally { retained = undefined }
      if (effective.length || response !== undefined) publish({ type: "batch", mutations: reconcile ? effective : mutations, direction, response })
    },
    clear() {
      const hadEdges = edges !== undefined
      edges = undefined
      if (apply({ type: "clear" }) || hadEdges) publish({ type: "clear" })
    },
  }
}
