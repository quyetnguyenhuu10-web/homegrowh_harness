import type { ChatPageRequest, ChatRenderBufferChange, ChatRenderItem } from "@hh/desktop-protocol/types"
import { PAGE_SIZE, MAX_RENDER_ROWS } from "../paging_limits.shared_leaf.js"
export { PAGE_SIZE, MAX_RENDER_ROWS } from "../paging_limits.shared_leaf.js";

/** A real viewport owner is composed by Host Public, not imported by this
 * application I/O policy. Its cursor and exact mutations are never copied. */
type TimelineWindow = {
  atTail(): boolean
  ids(): string[]
  live(row: ChatRenderItem): void
  open(rows: readonly ChatRenderItem[]): ChatRenderBufferChange
  page(rows: readonly ChatRenderItem[], request: ChatPageRequest,
    policy?: { keepLiveTail?: boolean }): ChatRenderBufferChange
  sync(rows: readonly ChatRenderItem[]): { atTail: boolean; rows: ChatRenderItem[] }
  range(rows: readonly ChatRenderItem[]): { first: number; last: number; older: boolean; newer: boolean }
  hasOlder(): boolean
  setHasOlder(value: boolean): void
}
export type TimelineWindowFactory = (options: { pageSize: number; maxRows: number; hasOlder?: boolean }) => TimelineWindow

/** Legacy loader adapter; retains the real SDK cursor supplied by Public. */
export function createHistoryPaging(load: () => Promise<readonly ChatRenderItem[]>, createWindow: TimelineWindowFactory) {
  const window = createWindow({ pageSize: PAGE_SIZE, maxRows: MAX_RENDER_ROWS, hasOlder: false })
  return {
    atTail: window.atTail, ids: window.ids, live: window.live,
    async open(): Promise<ChatRenderBufferChange> { return window.open(await load()) },
    async page(request: ChatPageRequest): Promise<ChatRenderBufferChange> { return window.page(await load(), request, { keepLiveTail: true }) },
  }
}

export type IndexedHistoryPage = { rows: readonly ChatRenderItem[]; has_older: boolean; has_newer: boolean }
export type IndexedPageCursor = { firstRowId: string; lastRowId: string }

/** A deleted/non-materialized DB anchor is recoverable; I/O failures are not. */
function missingIndexedAnchor(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false
  const failure = cause as { code?: unknown; operation?: unknown; type?: unknown; message?: unknown; causes?: unknown }
  if (failure.code === "INVALID_CURSOR") return true
  if (failure.operation === "read_display_cache_page" && failure.type === "state_error"
    && failure.message === "Page anchor was deleted or is not materialized") return true
  return Array.isArray(failure.causes) && failure.causes.some(missingIndexedAnchor)
}

/** Application-owned I/O policy over one SDK cursor and the worker-owned timeline.
 * `read` hydrates that same timeline; active opens never wait for SQLite. */
export function createIndexedHistoryPaging(
  read: (direction: "latest" | "older" | "newer", anchorId?: string,
    currentPage?: IndexedPageCursor) => Promise<IndexedHistoryPage>,
  rowsInRam: () => readonly ChatRenderItem[] | Promise<readonly ChatRenderItem[]>,
  active: () => boolean,
  createWindow: TimelineWindowFactory,
) {
  const window = createWindow({ pageSize: PAGE_SIZE, maxRows: MAX_RENDER_ROWS })
  const timeline = async () => rowsInRam()
  const probe = async (direction: "latest" | "older" | "newer", anchor?: string,
    currentPage?: IndexedPageCursor) => {
    let page: IndexedHistoryPage
    try { page = await read(direction, anchor, currentPage) }
    catch (cause) {
      if (!missingIndexedAnchor(cause)) throw cause
      // Explicit application policy: a lagging/deleted DB anchor may use the
      // latest durable page. This fallback is deliberately NOT in the SDK.
      page = await read("latest")
    }
    if (direction === "older" || direction === "latest") window.setHasOlder(page.has_older)
    return page
  }
  return {
    atTail: window.atTail, ids: window.ids, live: window.live,
    async sync(): Promise<{ atTail: boolean; rows: ChatRenderItem[] }> {
      if (!window.atTail()) return { atTail: false, rows: [] }
      if (!active() && !(await timeline()).length) await probe("latest")
      return window.sync(await timeline())
    },
    async open(): Promise<ChatRenderBufferChange> {
      if (!active() && (await timeline()).length < PAGE_SIZE) await probe("latest")
      return window.open(await timeline())
    },
    async page(request: ChatPageRequest): Promise<ChatRenderBufferChange> {
      // The ONE worker-owned timeline may contain sparse DB-backed windows
      // after compaction or from another sidebar of this same conversation.
      // Always hydrate the page adjacent to THIS viewport's own anchor first,
      // not the global first/last resident row (which may be far away).
      // The live Session itself never comes from SQLite. Its *older durable
      // history* remains pageable even while the model is running: requesting
      // an older/newer page only hydrates rows adjacent to this view's anchor
      // into the SAME worker timeline, without replacing active native rows.
      const visible = window.ids()
      if (visible.length) {
        const currentPage = { firstRowId: visible[0]!, lastRowId: visible.at(-1)! }
        if (request.direction === "older" && window.hasOlder())
          await probe("older", currentPage.firstRowId, currentPage)
        else if (request.direction === "newer" && !window.atTail())
          await probe("newer", currentPage.lastRowId, currentPage)
      }
      return window.page(await timeline(), request)
    },
  }
}
