import type { ChatPageRequest, ChatRenderBufferChange, ChatRenderItem } from "../protocol.js"
export const PAGE_SIZE = 120
export const MAX_RENDER_ROWS = 240

/** The Host owns history positions; UI owns reconciliation and DOM anchors. */
export function createHistoryPaging(load: () => Promise<readonly ChatRenderItem[]>) {
  let visible: string[] = []
  let hasNewer = false
  return {
    atTail: () => !hasNewer,
    ids: () => visible.slice(),
    live(row: ChatRenderItem) {
      if (!row.id || hasNewer) return
      if (!visible.includes(row.id)) visible.push(row.id)
      visible = visible.slice(-MAX_RENDER_ROWS)
    },
    async open(): Promise<ChatRenderBufferChange> {
      const history = await load(), items = history.slice(-PAGE_SIZE)
      visible = items.flatMap(item => item.id ? [item.id] : [])
      hasNewer = false
      return { type: "batch", mutations: [{ type: "clear" }, { type: "append", items }] }
    },
    async page(request: ChatPageRequest): Promise<ChatRenderBufferChange> {
      const wasAtTail = !hasNewer
      const history = await load()
      const first = history.findIndex(row => row.id === visible[0])
      const last = history.findIndex(row => row.id === visible.at(-1))
      const older = request.direction === "older"
      let start = first >= 0 ? first : Math.max(0, history.length - PAGE_SIZE)
      let end = last >= 0 ? last + 1 : history.length
      const next = older ? history.slice(Math.max(0, start - PAGE_SIZE), start) : history.slice(end, end + PAGE_SIZE)
      if (older) start -= next.length
      else end += next.length
      const trim = Math.max(0, end - start - MAX_RENDER_ROWS)
      if (older) end -= trim
      else start += trim
      visible = history.slice(start, end).flatMap(item => item.id ? [item.id] : [])
      // Live rows can enter load() while Host buffers their render events.
      // An older read that trims nothing must still accept those pending rows.
      hasNewer = older && wasAtTail && trim === 0 ? false : end < history.length
      return { type: "batch", direction: request.direction, mutations: [
        { type: older ? "prepend" : "append", items: next },
        ...(trim ? [{ type: older ? "trim_end" as const : "trim_start" as const, count: trim }] : []),
      ], response: { requestId: request.requestId, hasMore: older ? start > 0 : hasNewer,
        hasOlder: start > 0, hasNewer } }
    },
  }
}
