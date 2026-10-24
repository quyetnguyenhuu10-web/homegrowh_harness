import type { ChatPageRequest, ChatRenderBufferChange, ChatRenderItem } from "../protocol.public.js"
import { PAGE_SIZE, MAX_RENDER_ROWS } from "../paging_limits.js"
export { PAGE_SIZE, MAX_RENDER_ROWS } from "../paging_limits.js"

/** Legacy non-indexed adapter, kept for callers without a display index. */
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
      hasNewer = older && wasAtTail && trim === 0 ? false : end < history.length
      return { type: "batch", direction: request.direction, mutations: [
        { type: older ? "prepend" : "append", items: next },
        ...(trim ? [{ type: older ? "trim_end" as const : "trim_start" as const, count: trim }] : []),
      ], response: { requestId: request.requestId, hasMore: older ? start > 0 : hasNewer,
        hasOlder: start > 0, hasNewer } }
    },
  }
}

export type IndexedHistoryPage = { rows: readonly ChatRenderItem[]; has_older: boolean; has_newer: boolean }

/** A deleted/non-materialized DB anchor is recoverable; I/O failures are not. */
function missingIndexedAnchor(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false
  const failure = cause as { operation?: unknown; type?: unknown; message?: unknown; causes?: unknown }
  if (failure.operation === "read_display_cache_page" && failure.type === "state_error"
    && failure.message === "Page anchor was deleted or is not materialized") return true
  return Array.isArray(failure.causes) && failure.causes.some(missingIndexedAnchor)
}

/** An indexed viewport is only a cursor over ONE backend-owned timeline.
 * `read` MUST hydrate that same timeline before returning (the Host does this
 * through SessionRowRam.restoreRows). No second historical/active row cache
 * exists here, and active status affects only whether opening needs SQLite.
 */
export function createIndexedHistoryPaging(
  read: (direction: "latest" | "older" | "newer", anchorId?: string) => Promise<IndexedHistoryPage>,
  rowsInRam: () => readonly ChatRenderItem[] | Promise<readonly ChatRenderItem[]>,
  active: () => boolean = () => false,
) {
  let visible: string[] = []
  let hasOlder = true // unknown cold boundary until explicitly probed
  let hasNewer = false
  const ids = (items: readonly ChatRenderItem[]) => items.flatMap(item => item.id ? [item.id] : [])
  // Real backend worker_threads own row payloads. Every read is routed to the
  // owning worker rather than relying on a second in-process row cache.
  const timeline = async () => rowsInRam()
  const bounds = (rows: readonly ChatRenderItem[]) => ({
    first: rows.findIndex(row => row.id === visible[0]),
    last: rows.findIndex(row => row.id === visible.at(-1)),
  })
  const probe = async (direction: "latest" | "older" | "newer", anchor?: string) => {
    let page: IndexedHistoryPage
    try { page = await read(direction, anchor) }
    catch (cause) {
      if (!missingIndexedAnchor(cause)) throw cause
      // SQLite can lag an active RAM anchor. Request the newest durable page
      // without invalidating, replacing or reconstructing that RAM timeline.
      page = await read("latest")
    }
    if (direction === "older" || direction === "latest") hasOlder = page.has_older
    return page
  }
  const loadOlder = async () => {
    const previousHead = (await timeline()).find(row => row.id)?.id
    let anchor = previousHead
    // Follow bounded indexed pages if the durable writer is behind the RAM
    // head. Every page is absorbed by the same RAM owner before the next read.
    for (let attempt = 0; attempt < 8 && hasOlder; attempt++) {
      const page = await probe(anchor ? "older" : "latest", anchor)
      const nextHead = (await timeline()).find(row => row.id)?.id
      if (nextHead !== previousHead || !page.rows.length) break
      const nextAnchor = page.rows.find(row => row.id)?.id
      if (!nextAnchor || nextAnchor === anchor) break
      anchor = nextAnchor
    }
  }
  const boundaries = (rows: readonly ChatRenderItem[]) => {
    const { first, last } = bounds(rows)
    return { older: first > 0 || hasOlder,
      newer: last >= 0 && last < rows.length - 1 }
  }
  return {
    atTail: () => !hasNewer,
    ids: () => visible.slice(),
    async sync(): Promise<{ atTail: boolean; rows: ChatRenderItem[] }> {
      if (hasNewer) return { atTail: false, rows: [] }
      if (!active() && !(await timeline()).length) await probe("latest")
      const items = (await timeline()).slice(-MAX_RENDER_ROWS)
      visible = ids(items)
      return { atTail: true, rows: [...items] }
    },
    live(row: ChatRenderItem) {
      if (!row.id || hasNewer || visible.includes(row.id)) return
      visible = [...visible, row.id].slice(-MAX_RENDER_ROWS)
    },
    async open(): Promise<ChatRenderBufferChange> {
      if (!active() && (await timeline()).length < PAGE_SIZE) await probe("latest")
      const items = (await timeline()).slice(-PAGE_SIZE)
      visible = ids(items)
      hasNewer = false
      return { type: "batch", mutations: [{ type: "clear" }, { type: "append", items }] }
    },
    async page(request: ChatPageRequest): Promise<ChatRenderBufferChange> {
      const older = request.direction === "older"
      let rows = await timeline()
      let { first, last } = bounds(rows)
      if (older && first <= 0 && hasOlder) {
        await loadOlder()
        rows = await timeline(); ({ first, last } = bounds(rows))
      }
      const page = older
        ? rows.slice(Math.max(0, first - PAGE_SIZE), Math.max(0, first))
        : rows.slice(last + 1, last + 1 + PAGE_SIZE)
      const existing = new Set(visible)
      const novel = page.filter(row => !row.id || !existing.has(row.id))
      const addedIds = ids(novel)
      visible = older ? [...addedIds, ...visible] : [...visible, ...addedIds]
      // The Session stays entirely in backend RAM, not in the renderer window.
      const trim = Math.max(0, visible.length - MAX_RENDER_ROWS)
      if (trim) visible = older ? visible.slice(0, -trim) : visible.slice(trim)
      const edges = boundaries(rows)
      hasNewer = edges.newer
      return { type: "batch", direction: request.direction, mutations: [
        { type: older ? "prepend" : "append", items: novel },
        ...(trim ? [{ type: older ? "trim_end" as const : "trim_start" as const, count: trim }] : []),
      ], response: { requestId: request.requestId, hasMore: older ? edges.older : edges.newer,
        hasOlder: edges.older, hasNewer: edges.newer } }
    },
  }
}
