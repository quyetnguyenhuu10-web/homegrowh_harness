import type { ChatPageRequest, ChatRenderItem, MutableChatRenderBuffer } from "../../../package/chat-workspace/src/presentation/chat_container/types.js"

// Host CLI equivalent: page using the retained row identities, apply prepend /
// trim_end or append / trim_start, serialize requests, and restore latest by
// overlapping row identities. Fixture items stand in for projected DB rows.
export const SCROLL_PAGE_SIZE = 120
export const SCROLL_MAX_RENDER_ITEMS = SCROLL_PAGE_SIZE * 2

export function createScrollDemoPaging(initial: readonly ChatRenderItem[], buffer: MutableChatRenderBuffer, pageDelayMs = 0) {
  const history = [...initial]
  const positions = new Map(history.map((item, index) => [item.id, index]))
  let queue = Promise.resolve()

  const position = (item: ChatRenderItem | undefined) => item ? positions.get(item.id) : undefined
  const bounds = (rows: readonly ChatRenderItem[]) => ({
    hasOlder: (position(rows[0]) ?? 0) > 0,
    hasNewer: (position(rows.at(-1)) ?? history.length - 1) < history.length - 1,
  })

  const reset = () => {
    buffer.batch([
      { type: "clear" },
      { type: "append", items: history.slice(-SCROLL_PAGE_SIZE) },
    ])
  }

  // Mirrors Host CLI restoreLatest(): reuse overlapping rows instead of
  // clearing the conversation every time a new event is persisted.
  const refreshLatest = () => {
    const current = buffer.snapshot()
    const latest = history.slice(-SCROLL_PAGE_SIZE)
    const overlapStart = current.findIndex((item) => item.id === latest[0]?.id)
    const mutations = [] as Parameters<typeof buffer.batch>[0][number][]
    const overlap = overlapStart < 0 ? 0 : Math.min(current.length - overlapStart, latest.length)
    if (overlapStart >= 0 && current.slice(overlapStart, overlapStart + overlap)
      .every((item, i) => item.id === latest[i]?.id)) {
      if (overlapStart > 0) mutations.push({ type: "trim_start", count: overlapStart })
      for (let i = 0; i < overlap; i++) {
        if (JSON.stringify(current[overlapStart + i]) !== JSON.stringify(latest[i])) {
          const nextItem = latest[i]
          if (!nextItem?.id) throw new Error("Paged tool row requires a stable ID")
          mutations.push({ type: "update", id: nextItem.id, item: nextItem })
        }
      }
      if (overlap < latest.length) mutations.push({ type: "append", items: latest.slice(overlap) })
    } else {
      if (current.length) mutations.push({ type: "trim_start", count: current.length })
      mutations.push({ type: "append", items: latest })
    }
    if (mutations.length) buffer.batch(mutations)
  }

  const appendLatest = (item: ChatRenderItem) => {
    history.push(item)
    positions.set(item.id, history.length - 1)
    refreshLatest()
  }

  /** Demo paging retains the same tool row in history as a live handle updates it. */
  const toolBuffer: MutableChatRenderBuffer = {
    ...buffer,
    push(item) {
      if (item.type === "error_banner") buffer.push(item)
      else appendLatest(item)
    },
    update(id, item) {
      const index = positions.get(id)
      if (index === undefined || history[index]?.id !== id || !buffer.update(id, item)) return false
      history[index] = item
      return true
    },
  }

  const requestBuffer = {
    push(request: ChatPageRequest) {
      queue = queue.then(async () => {
        // Opt-in simulation of the real desktop cache/SQLite/HTTP/SSE trip.
        // The default remains the original instantaneous in-memory demo.
        if (pageDelayMs > 0) await new Promise(resolve => setTimeout(resolve, pageDelayMs))
        const current = buffer.snapshot()
        if (request.direction === "older") {
          const first = position(current[0]) ?? history.length
          const loaded = history.slice(Math.max(0, first - SCROLL_PAGE_SIZE), first)
          const combined = [...loaded, ...current]
          const trimEnd = Math.max(0, combined.length - SCROLL_MAX_RENDER_ITEMS)
          const state = bounds(trimEnd ? combined.slice(0, -trimEnd) : combined)
          buffer.batch([
            { type: "prepend", items: loaded },
            ...(trimEnd ? [{ type: "trim_end" as const, count: trimEnd }] : []),
          ], "older", { requestId: request.requestId, hasMore: state.hasOlder, ...state })
        } else {
          const last = position(current.at(-1)) ?? -1
          const loaded = history.slice(last + 1, last + 1 + SCROLL_PAGE_SIZE)
          const combined = [...current, ...loaded]
          const trimStart = Math.max(0, combined.length - SCROLL_MAX_RENDER_ITEMS)
          const state = bounds(trimStart ? combined.slice(trimStart) : combined)
          buffer.batch([
            { type: "append", items: loaded },
            ...(trimStart ? [{ type: "trim_start" as const, count: trimStart }] : []),
          ], "newer", { requestId: request.requestId, hasMore: state.hasNewer, ...state })
        }
        return undefined
      })
    },
  }

  return { reset, appendLatest, toolBuffer, requestBuffer, whenIdle: () => queue }
}
