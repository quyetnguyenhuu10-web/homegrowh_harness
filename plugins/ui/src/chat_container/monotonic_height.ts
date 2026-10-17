/** A layout floor, not a scroll controller. A shorter Markdown/status frame
 * cannot shrink the existing transcript until its window is replaced.
 * It never reads or changes scrollTop, paging state, or follow-bottom state.
 */
export function createMonotonicHeight(content: Pick<HTMLElement, "scrollHeight" | "style">) {
  let maximum = 0
  return {
    capture(): void {
      const measured = Math.ceil(content.scrollHeight)
      if (!Number.isFinite(measured) || measured <= maximum) return
      maximum = measured
      // Keep the normal full-viewport minimum as the window resizes, while
      // retaining the largest transcript height observed in this page.
      content.style.minHeight = `max(100%, ${maximum}px)`
    },
    reset(): void {
      maximum = 0
      content.style.removeProperty("min-height")
    },
  }
}
