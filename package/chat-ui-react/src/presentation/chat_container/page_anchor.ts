import type { PageAnchorBox, PageAnchor } from "./page_anchor.contract.js";
export type { PageAnchorBox } from "./page_anchor.contract.js";
export type { PageAnchor } from "./page_anchor.contract.js";

/** Snapshot immediately before DOM mutation. Visible rows have priority;
 * nearest off-screen neighbours are only fallbacks if trimming removes them.
 * This tracks content identity, not a scrollHeight delta or an array index. */
export function capturePageAnchor(boxes: readonly PageAnchorBox[], viewportHeight: number,
  scrollTop: number): PageAnchor | null {
  const visible: { id: string; offset: number }[] = []
  const before: { id: string; offset: number }[] = []
  const after: { id: string; offset: number }[] = []
  for (const box of boxes) {
    if (!box.id || box.bottom <= box.top) continue
    const candidate = { id: box.id, offset: box.top }
    if (box.bottom <= 0) before.push(candidate)
    else if (box.top >= viewportHeight) after.push(candidate)
    else visible.push(candidate)
  }
  const candidates = [...visible, ...after, ...before.reverse()]
  return candidates.length ? { scrollTop, candidates } : null
}

/** Read only the retained candidate's actual DOM coordinate, then compensate
 * relative to the CURRENT scroll position. Geometry sums may lag late fonts,
 * wrapping or image ResizeObserver entries. Clamp only at physical boundaries. */
export function pageAnchorTarget(anchor: PageAnchor | null,
  top: (id: string) => number | undefined, scrollTop: number, maximum: number): number | null {
  if (!anchor) return null
  for (const candidate of anchor.candidates) {
    const current = top(candidate.id)
    if (current !== undefined) return Math.max(0, Math.min(maximum, scrollTop + current - candidate.offset))
  }
  return null // none of the previous content survived; no fabricated row/index
}

/** A boolean 'ignore next scroll' can consume a real user scroll when the
 * browser emits no event for a no-op write. Match the actual applied position
 * instead, including duplicate/coalesced notifications of that correction. */
export function createScrollCorrectionTracker() {
  let expected: number | null = null
  return {
    record(top: number) { expected = top },
    clear() { expected = null },
    matches(top: number) {
      if (expected === null) return false
      if (Math.abs(top - expected) <= 0.5) return true
      expected = null
      return false
    },
  }
}
