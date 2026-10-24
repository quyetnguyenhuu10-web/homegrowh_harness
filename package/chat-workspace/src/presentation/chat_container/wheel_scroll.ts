/** Keep transcript wheel input in the same scroll frame as its rows.
 * Chromium's default wheel path may animate independently of React/geometry,
 * making the transcript appear to trail the user's wheel input. Do not take
 * ownership of embedded tool panes, terminal scrollback or code blocks.
 */
export type WheelViewport = Pick<HTMLElement, "scrollTop">
export type WheelSize = { clientHeight: number; maximum: number }

/** A disk/HTTP page arrives later than an in-memory demo page. Start loading
 * before the viewport runs out of rows; the scroll controller still retains
 * the visible DOM anchor when the page eventually commits. */
export function pageApproachDistance(clientHeight: number): number {
  return Math.min(1600, Math.max(280, clientHeight * 1.5))
}

export function wheelPixels(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (!Number.isFinite(deltaY)) return 0
  if (deltaMode === 1) return deltaY * 16 // WheelEvent.DOM_DELTA_LINE
  if (deltaMode === 2) return deltaY * pageHeight // WheelEvent.DOM_DELTA_PAGE
  return deltaY
}

export function advanceWheel(viewport: WheelViewport, size: WheelSize, deltaY: number, deltaMode: number): number {
  const distance = wheelPixels(deltaY, deltaMode, size.clientHeight)
  const next = Math.max(0, Math.min(size.maximum, viewport.scrollTop + distance))
  if (next !== viewport.scrollTop) viewport.scrollTop = next
  return next
}

function insideNestedScroller(viewport: HTMLElement, target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return false
  // Terminals handle wheel input internally, even when their DOM viewport
  // has overflow:hidden. Never intercept their input at the transcript level.
  if (target.closest(".terminal-tool__viewport, .xterm")) return true
  // Inspect only known independently scrolling panes. Scanning scrollHeight
  // on *every* ancestor of every markdown span forces synchronous layout.
  const nested = target.closest<HTMLElement>(
    ".tool-group__scroll, .terminal-manager__output, .markdown pre, .markdown table, .user-bubble__content[data-collapsed='true']",
  )
  return nested !== null && nested !== viewport && nested.scrollHeight > nested.clientHeight + 1
}

/** Native non-passive listener: React's delegated onWheel is passive in Chromium. */
export function attachInstantWheelScroll(viewport: HTMLDivElement, size: () => WheelSize): () => void {
  const onWheel = (event: WheelEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey
      || Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.deltaY === 0
      || insideNestedScroller(viewport, event.target)) return
    // Non-cancelable input can still trigger native scrolling. Do not add
    // a second programmatic scroll on top of that movement.
    if (!event.cancelable) return
    // Cancel Chromium easing; move the entire transcript exactly once.
    event.preventDefault()
    advanceWheel(viewport, size(), event.deltaY, event.deltaMode)
  }
  viewport.addEventListener("wheel", onWheel, { passive: false })
  return () => viewport.removeEventListener("wheel", onWheel)
}
