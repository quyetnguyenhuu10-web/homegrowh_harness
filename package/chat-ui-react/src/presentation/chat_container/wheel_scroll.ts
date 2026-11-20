/** Keep wheel movement in the transcript's scroll owner. Mouse-wheel detents
 * move through intermediate CSS pixels; high-resolution trackpad deltas still
 * move immediately. Embedded tools retain their independent wheel handling.
 */

import type { WheelViewport, WheelSize } from "./wheel_scroll.contract.js";
export type { WheelViewport } from "./wheel_scroll.contract.js";
export type { WheelSize } from "./wheel_scroll.contract.js";

/** Exact physical edge, not prefetch proximity. The scroll input determines
 * direction; ResizeObserver and content growth must never request a page. */
export function scrollEdgeReached(scrollTop: number, maximum: number, direction: "older" | "newer"): boolean {
  // scrollHeight/clientHeight are integer-rounded while scrollTop can be a
  // fractional CSS pixel. Two pixels covers both rounding errors without
  // turning a physical edge check back into proximity-based prefetching.
  return direction === "older" ? scrollTop <= 2 : maximum - scrollTop <= 2
}

export function wheelPixels(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (!Number.isFinite(deltaY)) return 0
  if (deltaMode === 1) return deltaY * 16 // WheelEvent.DOM_DELTA_LINE
  if (deltaMode === 2) return deltaY * pageHeight // WheelEvent.DOM_DELTA_PAGE
  return deltaY
}

export function advanceWheel(viewport: WheelViewport, size: WheelSize, deltaY: number, deltaMode: number): number {
  const distance = wheelPixels(deltaY, deltaMode, size.clientHeight)
  // The DOM clamps against the current physical range. A cached maximum can
  // lag a child Markdown/image commit and strand the reader before the end.
  const next = Math.max(0, viewport.scrollTop + distance)
  if (next !== viewport.scrollTop) viewport.scrollTop = next
  return viewport.scrollTop
}

export function insideNestedScroller(viewport: HTMLElement, target: EventTarget | null,
  deltaY?: number): boolean {
  if (!target || !(target instanceof Element)) return false
  // Terminals handle wheel input internally, even when their DOM viewport
  // has overflow:hidden. Never intercept their input at the transcript level.
  if (target.closest(".terminal-tool__viewport, .xterm")) return true
  // An Undo history info panel has its own scroll area. Its JSON detail can
  // scroll independently as well; if the JSON fits, the outer popup still
  // needs the wheel instead of letting the transcript steal it.
  const historyPopup = target.closest<HTMLElement>(".file-change-popover")
  if (historyPopup && historyPopup !== viewport) {
    const details = target.closest<HTMLElement>(".file-change-attempt pre")
    if (details && details.scrollHeight > details.clientHeight + 1) return true
    if (historyPopup.scrollHeight > historyPopup.clientHeight + 1) return true
  }
  // Inspect only known independently scrolling panes. Scanning scrollHeight
  // on *every* ancestor of every markdown span forces synchronous layout.
  const nested = target.closest<HTMLElement>(
    ".tool-group__scroll, .terminal-manager__output, .markdown pre, .markdown table, " +
    "[data-streamdown='code-block-body'], [data-streamdown='table-wrapper'] > div, " +
    ".user-bubble__content[data-collapsed='true']",
  )
  if (!nested || nested === viewport || nested.scrollHeight <= nested.clientHeight + 1) return false
  // Only retain a wheel while the inner pane can actually move in its
  // direction. At its own edge, the gesture must chain to the transcript:
  // without this, wheel at the transcript edge never emits onScroll and the
  // user's explicit pagination intent disappears over Markdown/tool panes.
  if (deltaY === undefined) return true
  if (deltaY < 0) return nested.scrollTop > 2
  if (deltaY > 0) return nested.scrollHeight - nested.clientHeight - nested.scrollTop > 2
  return true
}

/** Native non-passive listener: React's delegated onWheel is passive in Chromium.
 * Keep the public name for existing ChatScrollMechanics callers.
 */
export function attachInstantWheelScroll(viewport: HTMLDivElement, size: () => WheelSize,
  onTranscriptWheel?: (event: WheelEvent) => void, surface: HTMLElement = viewport): () => void {
  let frame = 0
  let targetTop: number | null = null
  let lastDrivenTop: number | null = null
  let lastFrameAt: number | null = null
  const cancel = () => {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    targetTop = null
    lastDrivenTop = null
    lastFrameAt = null
  }
  const step = (now: number) => {
    frame = 0
    if (targetTop === null) return
    // Scrollbar dragging, keyboard input, paging and anchor restoration own
    // their changes. An in-flight wheel tween must never pull them back.
    if (lastDrivenTop !== null && Math.abs(viewport.scrollTop - lastDrivenTop) > 1) {
      cancel()
      return
    }
    const elapsed = lastFrameAt === null ? 16 : Math.max(1, Math.min(48, now - lastFrameAt))
    lastFrameAt = now
    const before = viewport.scrollTop
    const remaining = targetTop - before
    const advance = Math.abs(remaining) < 0.6 ? remaining
      : remaining * (1 - Math.exp(-elapsed / 45))
    viewport.scrollTop = before + advance
    lastDrivenTop = viewport.scrollTop
    if (Math.abs(targetTop - viewport.scrollTop) <= 0.6
      || Math.abs(viewport.scrollTop - before) < 0.01) {
      // DOM clamps to its actual range, including after a content resize.
      cancel()
      return
    }
    frame = requestAnimationFrame(step)
  }
  const onWheel = (event: WheelEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey
      || Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.deltaY === 0
      || insideNestedScroller(viewport, event.target, event.deltaY)) {
      cancel()
      return
    }
    // On non-cancelable events Chromium owns the movement. Never apply our
    // unfinished tween on top of native scrolling.
    if (!event.cancelable) {
      cancel()
      onTranscriptWheel?.(event)
      return
    }
    event.preventDefault()
    const distance = wheelPixels(event.deltaY, event.deltaMode, size().clientHeight)
    // Small trackpad deltas are already continuous and must stay responsive.
    // Detented wheels (including line-mode events) need frames between ticks.
    const smooth = targetTop !== null || event.deltaMode !== 0 || Math.abs(distance) >= 24
    if (smooth && typeof requestAnimationFrame === "function"
      && !(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches)) {
      // The reader's upward intent must unpin the tail BEFORE the first frame;
      // otherwise scroll_controller can snap the first interpolated step back.
      onTranscriptWheel?.(event)
      const current = viewport.scrollTop
      const pending = targetTop === null ? current : targetTop
      const base = (pending - current) * distance < 0 ? current : pending
      // Do not force a synchronous scrollHeight/clientHeight layout read on
      // every wheel tick. Chromium clamps each rAF write to the real DOM edge;
      // the step loop terminates as soon as the physical viewport stops moving.
      targetTop = Math.max(0, base + distance)
      if (!frame && Math.abs(targetTop - current) > 0.01)
        frame = requestAnimationFrame(step)
      return
    }
    cancel()
    advanceWheel(viewport, size(), event.deltaY, event.deltaMode)
    onTranscriptWheel?.(event)
  }
  surface.addEventListener("wheel", onWheel, { passive: false })
  return () => {
    cancel()
    surface.removeEventListener("wheel", onWheel)
  }
}
