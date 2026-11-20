import type { PageRequest, TimelineRow, WindowChange } from "./types.js"
import { failure } from "./error.js"

/** Payload-free viewport cursor. Callers supply snapshots and perform I/O;
 * opening/paging never deletes rows or changes the source timeline lifecycle. */
export function createTimelineWindow<R extends TimelineRow>(options: { pageSize: number; maxRows: number; hasOlder?: boolean }) {
  const { pageSize, maxRows } = options
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || !Number.isSafeInteger(maxRows) || maxRows < pageSize)
    throw failure("window", "Window sizes must be positive safe integers with maxRows >= pageSize")
  let visible: string[] = []
  let hasOlder = options.hasOlder ?? true
  let hasNewer = false
  const ids = (rows: readonly R[]) => rows.flatMap(row => row.id ? [row.id] : [])
  const range = (rows: readonly R[]) => {
    const first = rows.findIndex(row => row.id === visible[0])
    const last = rows.findIndex(row => row.id === visible.at(-1))
    return { first, last, older: first > 0 || hasOlder, newer: last >= 0 && last < rows.length - 1 }
  }
  return {
    atTail: () => !hasNewer,
    ids: () => visible.slice(),
    hasOlder: () => hasOlder,
    setHasOlder(value: boolean) {
      if (typeof value !== "boolean") throw failure("window", "History boundary must be boolean")
      hasOlder = value
    },
    range,
    live(row: R) {
      if (!row.id || hasNewer || visible.includes(row.id)) return
      if (visible.length >= maxRows) hasOlder = true
      visible = [...visible, row.id].slice(-maxRows)
    },
    open(rows: readonly R[]): WindowChange<R> {
      const items = rows.slice(-pageSize)
      visible = ids(items); hasNewer = false
      return { type: "batch", mutations: [{ type: "clear" }, { type: "append", items }] }
    },
    sync(rows: readonly R[]): { atTail: boolean; rows: R[] } {
      if (hasNewer) return { atTail: false, rows: [] }
      const items = rows.slice(-maxRows)
      const updated = ids(items)
      // A tail resync can also discard the previously visible oldest row.
      if (visible.length && updated.length && visible[0] !== updated[0]) hasOlder = true
      visible = updated
      return { atTail: true, rows: items }
    },
    page(rows: readonly R[], request: PageRequest, policy: { keepLiveTail?: boolean } = {}): WindowChange<R> {
      if ((request.direction !== "older" && request.direction !== "newer")
        || !Number.isSafeInteger(request.requestId) || request.requestId < 0)
        throw failure("page", "Invalid page direction or request identity")
      const older = request.direction === "older"
      const wasAtTail = !hasNewer
      const { first, last } = range(rows)
      const next = older ? rows.slice(Math.max(0, first - pageSize), Math.max(0, first))
        : rows.slice(last + 1, last + 1 + pageSize)
      const existing = new Set(visible)
      const novel = next.filter(row => !row.id || !existing.has(row.id))
      const addedIds = ids(novel)
      visible = older ? [...addedIds, ...visible] : [...visible, ...addedIds]
      const trim = Math.max(0, visible.length - maxRows)
      if (trim) visible = older ? visible.slice(0, -trim) : visible.slice(trim)
      // Reaching the oldest durable page sets hasOlder=false. If a subsequent
      // newer page trims rows from the *front*, those rows become pageable
      // history again (and may be evicted from worker RAM after this render).
      // Do not preserve the stale oldest-boundary flag across this move.
      if (!older && trim > 0) hasOlder = true
      const edges = range(rows)
      // Explicit caller policy for a loader that buffers live-tail updates
      // during an Older read. An untrimmed window still accepts those updates.
      hasNewer = policy.keepLiveTail && older && wasAtTail && trim === 0 ? false : edges.newer
      return { type: "batch", direction: request.direction, mutations: [
        { type: older ? "prepend" : "append", items: novel },
        ...(trim ? [{ type: older ? "trim_end" as const : "trim_start" as const, count: trim }] : []),
      ], response: { requestId: request.requestId, hasMore: older ? edges.older : edges.newer,
        hasOlder: edges.older, hasNewer } }
    },
  }
}
