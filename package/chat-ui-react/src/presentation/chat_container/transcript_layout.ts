import type { TranscriptGeometry } from "./transcript_geometry.contract.js"

/** One mounted transcript owns this observer, DOM bindings and height cache.
 * Structural/setup commits measure the full mounted window. ResizeObserver supplies
 * border-box sizes. Ordinary scrolling/streaming restoration uses the cache;
 * page commit/reflow restoration separately reads a retained anchor's DOM box.
 */
export function createTranscriptLayout(
  viewport: HTMLElement, inner: HTMLElement, onResize: () => void, geometry: TranscriptGeometry,
) {
  let observed = new Map<HTMLElement, string>()
  const elements = new Map<string, HTMLElement>()
  let padding = -1, border = -1, gap = -1, origin = 0
  // Only layout/resize phases read dimensions. Input handlers consume these
  // numbers without synchronously flushing pending Markdown/style work.
  const viewportSize = { clientHeight: 0, scrollHeight: 0, maximum: 0 }
  const measureViewport = () => {
    viewportSize.clientHeight = viewport.clientHeight
    viewportSize.scrollHeight = viewport.scrollHeight
    viewportSize.maximum = Math.max(0, viewportSize.scrollHeight - viewportSize.clientHeight)
  }
  const boxes = new WeakMap<Element, { width: number; height: number }>()
  const spacing = (relocate: boolean) => {
    const style = getComputedStyle(inner)
    const nextPadding = Number.parseFloat(style.paddingTop) || 0
    const nextGap = Number.parseFloat(style.rowGap) || 0
    const nextBorder = Number.parseFloat(style.borderTopWidth) || 0
    if (relocate) origin = inner.getBoundingClientRect().top - viewport.getBoundingClientRect().top
      + viewport.scrollTop + nextBorder + nextPadding
    else origin += nextPadding - padding + nextBorder - border
    if (relocate || nextPadding !== padding || nextBorder !== border || nextGap !== gap) geometry.spacing(origin, nextGap)
    padding = nextPadding; border = nextBorder; gap = nextGap
  }
  const observer = new ResizeObserver(entries => {
    let relocate = false, viewportChanged = false
    for (const entry of entries) {
      const target = entry.target
      const box = entry.borderBoxSize[0]
      if (!(target instanceof HTMLElement) || !box) continue
      const binding = observed.get(target)
      if (binding) {
        geometry.resize(binding, box.blockSize)
      } else if (target === viewport || target === inner) {
        viewportChanged = true
        const prior = boxes.get(target)
        relocate ||= prior === undefined || prior.width !== box.inlineSize
          || target === viewport && prior.height !== box.blockSize
        boxes.set(target, { width: box.inlineSize, height: box.blockSize })
      }
    }
    if (viewportChanged) spacing(relocate)
    // Publish one fresh viewport measurement for this observer batch, even
    // when only an overflowing row (not the inner border box) changed size.
    measureViewport()
    onResize()
  })
  spacing(true)
  measureViewport()
  observer.observe(viewport)
  observer.observe(inner)
  return {
    geometry,
    viewportSize: viewportSize as Readonly<typeof viewportSize>,
    measureViewport,
    element: (id: string) => elements.get(id),
    sync(rows: readonly HTMLElement[]) {
      const next = new Map<HTMLElement, string>()
      elements.clear()
      const height = (node: HTMLElement) => {
        // Structural commits can also change retained descendants (Markdown,
        // grouped tools, wrapping). Their last observer box is not a receipt
        // for this DOM. Measure the complete mounted window before publishing.
        const size = node.getBoundingClientRect().height
        return size
      }
      geometry.replace(rows.map(row => {
        const id = row.dataset.rowId ?? ""
        next.set(row, id)
        elements.set(id, row)
        return { id, height: height(row) }
      }))
      for (const node of observed.keys()) if (!next.has(node)) observer.unobserve(node)
      for (const node of next.keys()) if (!observed.has(node)) observer.observe(node, { box: "border-box" })
      observed = next
      spacing(true)
      measureViewport()
    },
    dispose() { observer.disconnect(); observed.clear(); elements.clear() },
  }
}

export type TranscriptLayout = ReturnType<typeof createTranscriptLayout>
