/**
 * @shared-leaf-reason: Both the streaming tool-row heading and the grouped-tool
 * scroll heading require identical measured-line sweep positions and keyframes.
 * @shared-leaf-alternatives: Duplicating the geometry in each renderer would
 * desynchronize wrapped-line progression; neither renderer owns the other.
 */
/** The background-clip:text sweep follows the visual reading order, not the
 * width of a rectangle around several wrapped lines. This geometry is pure:
 * DOM measurement stays with the mounted presentation row. */
export type SweepLine = { left: number; right: number; top: number; height: number }
export type SweepPositionKeyframe = { offset: number; backgroundPosition: string }

/** Read real, rendered glyph line boxes without changing a link, label,
 * accessible text node or the heading's React markup. */
export function measureSweepTextLines(target: HTMLElement): SweepLine[] {
  const origin = target.getBoundingClientRect()
  if (!origin.width || !origin.height) return []
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  const fragments: SweepLine[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue
    // The statistics count has a clipped 1px accessibility duplicate; its
    // rendered digits, not this hidden text, belong to the visual sweep.
    if (node.parentElement?.closest(".tool-group__count-readable")) continue
    range.selectNodeContents(node)
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 && rect.height > 0) fragments.push({
        left: rect.left - origin.left, right: rect.right - origin.left,
        top: rect.top - origin.top, height: rect.height,
      })
    }
  }
  range.detach()
  return mergeSweepLineFragments(fragments)
}

/** Text nodes and links can contribute separate rectangles on the same line. */
export function mergeSweepLineFragments(fragments: readonly SweepLine[]): SweepLine[] {
  const ordered = fragments.filter(line => Number.isFinite(line.left) && Number.isFinite(line.right)
    && Number.isFinite(line.top) && Number.isFinite(line.height)
    && line.right > line.left && line.height > 0)
    .sort((a, b) => a.top + a.height / 2 - (b.top + b.height / 2) || a.left - b.left)
  const lines: SweepLine[] = []
  for (const piece of ordered) {
    const center = piece.top + piece.height / 2
    const matched = lines.find(line => Math.abs(line.top + line.height / 2 - center)
      <= Math.max(3, Math.min(line.height, piece.height) * .35))
    if (!matched) { lines.push({ ...piece }); continue }
    const bottom = Math.max(matched.top + matched.height, piece.top + piece.height)
    matched.top = Math.min(matched.top, piece.top)
    matched.height = bottom - matched.top
    matched.left = Math.min(matched.left, piece.left)
    matched.right = Math.max(matched.right, piece.right)
  }
  return lines.sort((a, b) => a.top - b.top || a.left - b.left)
}

/** A single gradient strip moves left-to-right across each visual line in
 * sequence. Equal offsets at row boundaries jump to the following baseline:
 * they do not sweep diagonally across unrelated text or repeat each row at
 * the same time. Distances allocate time at one constant visual speed. */
export function sweepLineKeyframes(lines: readonly SweepLine[], band: number): SweepPositionKeyframe[] {
  if (!Number.isFinite(band) || band <= 0 || !lines.length) return []
  const total = lines.reduce((length, line) => length + line.right - line.left + band, 0)
  if (total <= 0) return []
  const frames: SweepPositionKeyframe[] = []
  let distance = 0
  for (const line of lines) {
    const start = `${line.left - band}px ${line.top}px, 0 0`
    const end = `${line.right}px ${line.top}px, 0 0`
    frames.push({ offset: distance / total, backgroundPosition: start })
    distance += line.right - line.left + band
    frames.push({ offset: distance / total, backgroundPosition: end })
  }
  return frames
}
