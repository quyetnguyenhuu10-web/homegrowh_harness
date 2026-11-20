import type { GeometryRow } from "./transcript_geometry.contract.js";
export type { GeometryRow } from "./transcript_geometry.contract.js";

/** Natural-flow coordinates only: all user and model rows participate in the
 * same scroll anchor. Height changes invalidate only their suffix.
 */
export function createTranscriptGeometry() {
  let rows: GeometryRow[] = [], starts: number[] = [], ends: number[] = []
  let origin = 0, gap = 0, dirty = 0
  let indices = new Map<string, number>()
  const refresh = () => {
    if (dirty < rows.length) {
      for (let i = dirty; i < rows.length; i++) {
        starts[i] = i === 0 ? origin : ends[i - 1] + gap
        ends[i] = starts[i] + rows[i].height
      }
      dirty = rows.length
    }
  }
  return {
    replace(next: readonly GeometryRow[]) {
      rows = next.map(row => ({ ...row }))
      indices = new Map(rows.map((row, index) => [row.id, index]))
      starts = []; ends = []; dirty = 0
    },
    spacing(nextOrigin: number, nextGap: number) {
      if (origin === nextOrigin && gap === nextGap) return
      origin = nextOrigin; gap = nextGap; dirty = 0
    },
    resize(id: string, height: number) {
      const i = indices.get(id)
      if (i === undefined) return
      const row = rows[i]
      if (row.height !== height) { row.height = height; dirty = Math.min(dirty, i) }
    },
    top(id: string): number | undefined { refresh(); const i = indices.get(id); return i === undefined ? undefined : starts[i] },
    trimmed(count: number): number {
      refresh()
      const n = Math.max(0, Math.min(rows.length, Math.floor(count)))
      return n ? ends[n - 1] - origin + (n < rows.length ? gap : 0) : 0
    },
    anchor(scrollTop: number): { id: string; offset: number } | null {
      refresh()
      let low = 0, high = rows.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (ends[middle] <= scrollTop) low = middle + 1
        else high = middle
      }
      return low >= rows.length ? null : { id: rows[low].id, offset: starts[low] - scrollTop }
    },
  }
}
