import type { HistoryDirection, TimelineOptions, TimelineRow } from "./types.js"
import { call, copyValue, failure, identity } from "./error.js"

/** One ordered timeline instance. Its caller decides where it lives and when a
 * native run may hand off. History merge and viewport trim never end a run. */
export function createConversationTimeline<R extends TimelineRow>(options: TimelineOptions<R> = {}) {
  let timeline: R[] = []
  const positions = new Map<string, number>()
  const ordinals = new Map<string, bigint>()
  let active: { sendId: string; touched: Set<string> } | null = null
  const copy = (row: R) => copyValue(row, options.copy)
  const ordinary = (row: R): R => {
    const { activeSessionId: _active, ...rest } = row
    return rest as R
  }
  const reindex = () => {
    positions.clear()
    timeline.forEach((row, index) => { if (row.id) positions.set(row.id, index) })
  }
  const checkRow = (row: R) => {
    if (typeof row !== "object" || row === null || Array.isArray(row)
      || row.id !== undefined && (typeof row.id !== "string" || !row.id))
      throw failure("row", "Row must be an object with an optional nonempty ID")
  }
  return {
    size: () => timeline.length,
    isActive: () => active !== null,
    begin(sendId: string) {
      identity(sendId, "begin")
      if (active) throw failure("begin", "Active Session already owns this conversation", [], "state_error")
      active = { sendId, touched: new Set() }
    },
    remember(row: R): R {
      checkRow(row)
      if (!row.id) return copy(row) // Unkeyed input has no resident identity.
      const current = copy(active ? { ...row, sendId: row.sendId ?? active.sendId,
        activeSessionId: active.sendId } : ordinary(row))
      // Prepare the caller's copy before changing owned state; a failed copier
      // must not leave an update which the caller never acknowledged.
      const result = copy(current)
      const index = positions.get(row.id)
      if (index === undefined) { positions.set(row.id, timeline.length); timeline.push(current) }
      else timeline[index] = current
      active?.touched.add(row.id)
      return result
    },
    remove(rowId: string) {
      identity(rowId, "remove")
      const index = positions.get(rowId)
      if (index === undefined) return
      timeline.splice(index, 1); ordinals.delete(rowId); active?.touched.delete(rowId); reindex()
    },
    get(id: string): R | undefined {
      identity(id, "get")
      const index = positions.get(id)
      return index === undefined ? undefined : copy(timeline[index])
    },
    has(id: string) { identity(id, "has"); return positions.has(id) },
    rows: (): R[] => timeline.map(copy),
    activeRows: (): R[] => active ? timeline.filter(row => row.id && active!.touched.has(row.id)).map(copy) : [],
    /** Evict ONLY rows the caller has already committed to its durable store.
     * Operates on this same timeline array; no shadow timeline or row snapshot
     * is allocated. Pinned viewport identities and the live tail stay resident,
     * while the DB remains authoritative for older pages.
     *
     * An active native Send is never evicted, even when the caller scheduled an
     * old compaction before that Send began. */
    evictPersisted(pinnedIds: readonly string[], tailRows: number): number {
      if (!Array.isArray(pinnedIds) || pinnedIds.some(id => typeof id !== "string" || !id)
        || !Number.isSafeInteger(tailRows) || tailRows < 0)
        throw failure("evict_persisted", "Invalid retained viewport or tail size")
      if (active) return timeline.length
      const pinned = new Set(pinnedIds)
      const tailStart = Math.max(0, timeline.length - tailRows)
      let write = 0
      for (let read = 0; read < timeline.length; read++) {
        const row = timeline[read]!
        if (read >= tailStart || row.id && pinned.has(row.id)) {
          timeline[write++] = row
        } else if (row.id) {
          ordinals.delete(row.id)
        }
      }
      timeline.length = write
      reindex()
      return write
    },
    restoreRows(history: readonly R[], direction: HistoryDirection = "latest", sourceOrdinals?: readonly bigint[]) {
      if (!["latest", "older", "newer"].includes(direction)) throw failure("restore", "Invalid history direction")
      if (!Array.isArray(history)) throw failure("restore", "History must be an array")
      history.forEach(checkRow)
      if (sourceOrdinals !== undefined && (!Array.isArray(sourceOrdinals) || sourceOrdinals.length !== history.length
        || sourceOrdinals.some(value => typeof value !== "bigint" || value < 0n)))
        throw failure("restore", "Invalid display cache ordinals")
      // Clone first, so clone/validation errors cannot partially mutate history.
      const incoming = history.flatMap((row, index) => row.id
        ? [{ row: copy(ordinary(row)), ordinal: sourceOrdinals?.[index] }] : [])
      if (!incoming.length) return
      const nextOrdinals = new Map(ordinals)
      for (const item of incoming) if (item.ordinal !== undefined) nextOrdinals.set(item.row.id!, item.ordinal)
      const nextKnown = Array<number | undefined>(incoming.length)
      let next: number | undefined
      for (let i = incoming.length - 1; i >= 0; i--) {
        nextKnown[i] = next
        const index = positions.get(incoming[i].row.id!)
        if (index !== undefined) next = index
      }
      const gaps = new Map<number, R[]>()
      const seen = new Set<string>()
      let previous: number | undefined
      for (let i = 0; i < incoming.length; i++) {
        const { row, ordinal } = incoming[i]
        if (!row.id || seen.has(row.id)) continue
        seen.add(row.id)
        const existing = positions.get(row.id)
        if (existing !== undefined) { previous = existing; continue }
        let position = nextKnown[i] ?? (previous === undefined
          ? direction === "newer" ? timeline.length : 0 : previous + 1)
        if (nextKnown[i] === undefined && previous === undefined && ordinal !== undefined) {
          for (let index = 0; index < timeline.length; index++) {
            const known = nextOrdinals.get(timeline[index].id ?? "")
            if (known !== undefined && known > ordinal) { position = index; break }
            if (known !== undefined && known <= ordinal) position = index + 1
          }
        }
        const group = gaps.get(position) ?? []
        group.push(row); gaps.set(position, group)
      }
      const merged: R[] = []
      for (let i = 0; i <= timeline.length; i++) {
        merged.push(...(gaps.get(i) ?? []))
        if (i < timeline.length) merged.push(timeline[i])
      }
      timeline = merged
      ordinals.clear()
      for (const [id, ordinal] of nextOrdinals) ordinals.set(id, ordinal)
      reindex()
    },
    /** Caller-authorized handoff. No rows returned, no callback/transport/DB ACK
     * is interpreted as native termination. Only managed active markers change. */
    handoff(sendId: string, remove?: (row: R) => boolean): void {
      identity(sendId, "handoff")
      if (!active || active.sendId !== sendId)
        throw failure("handoff", "Session RAM handoff identity mismatch", [], "state_error")
      const removed = new Set<string>()
      // Evaluate caller policy against copies before changing any row.
      if (remove) for (const row of timeline)
        if (call("handoff", () => remove(copy(row))) && row.id) removed.add(row.id)
      for (const id of active.touched) {
        const index = positions.get(id)
        if (index !== undefined && !removed.has(id)) timeline[index] = ordinary(timeline[index])
      }
      if (removed.size) {
        timeline = timeline.filter(row => !row.id || !removed.has(row.id))
        for (const id of removed) ordinals.delete(id)
        reindex()
      }
      active = null
    },
  }
}
