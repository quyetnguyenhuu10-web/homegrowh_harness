/** Reveal selection inside navigation only, without scrolling the transcript. */
export function revealSelectedConversation(root: ParentNode): void {
  const row = root.querySelector<HTMLElement>(".left-panel__nav .left-panel__conversation.is-active")
  if (!row) return
  const scrollers = [row.closest<HTMLElement>(".left-panel__project-conversation-list"),
    row.closest<HTMLElement>(".left-panel__nav")]
  for (const scroller of scrollers) {
    if (!scroller || scroller.clientHeight <= 0 || scroller.scrollHeight <= scroller.clientHeight) continue
    // Re-measure after moving the inner list before revealing the outer nav.
    const bounds = row.getBoundingClientRect()
    const top = scroller.getBoundingClientRect().top + scroller.clientTop
    const bottom = top + scroller.clientHeight
    if (bounds.top < top) scroller.scrollTop += bounds.top - top
    else if (bounds.bottom > bottom) scroller.scrollTop += bounds.bottom - bottom
  }
}

/** Inner preview lists use native sticky positioning. The outer navigation
 * needs an independent edge slot because repository folds clip descendants.
 * Measure the original row, never the slot, and keep its layout unchanged. */
export function installSelectedConversationSticky(root: ParentNode, onPin: (edge: "top" | "bottom" | null) => void): () => void {
  const nav = root.querySelector<HTMLElement>(".left-panel__nav")
  if (!nav) { onPin(null); return () => {} }
  let edge: "top" | "bottom" | null = null
  let frame = 0
  let observed: HTMLElement[] = []
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => schedule())
  const setEdge = (next: typeof edge) => {
    if (edge === next) return
    edge = next
    onPin(next)
  }
  const measure = () => {
    frame = 0
    const row = nav.querySelector<HTMLElement>(".left-panel__conversation-row:not(.left-panel__sticky-conversation):has(> .left-panel__conversation.is-active)")
    const targets = [nav, ...Array.from(nav.querySelectorAll<HTMLElement>(".left-panel__projects-section")),
      ...(row ? [row, row.closest<HTMLElement>(".left-panel__project-conversation-list")].filter((node): node is HTMLElement => node !== null) : [])]
    if (targets.length !== observed.length || targets.some((node, index) => node !== observed[index])) {
      observer?.disconnect()
      for (const target of targets) observer?.observe(target)
      observed = targets
    }
    if (!row || row.parentElement?.closest("[hidden], [inert]") || !row.getClientRects().length) { setEdge(null); return }
    const bounds = row.getBoundingClientRect()
    const viewport = nav.getBoundingClientRect()
    const top = viewport.top + nav.clientTop
    const bottom = top + nav.clientHeight
    if (bounds.height <= 0 || bounds.height > nav.clientHeight) { setEdge(null); return }
    const next = bounds.top < top - 0.5 ? "top" : bounds.bottom > bottom + 0.5 ? "bottom" : null
    if (next) {
      nav.style.setProperty("--selected-sticky-top", `${nav.scrollTop + (next === "top" ? 0 : nav.clientHeight - bounds.height)}px`)
      nav.style.setProperty("--selected-sticky-left", `${bounds.left - viewport.left - nav.clientLeft + nav.scrollLeft}px`)
      nav.style.setProperty("--selected-sticky-width", `${bounds.width}px`)
    }
    setEdge(next)
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(measure) }
  nav.dataset.selectedSticky = "true"
  nav.addEventListener("scroll", schedule, { capture: true, passive: true })
  const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(schedule)
  mutations?.observe(nav, { childList: true, subtree: true })
  measure()
  // The caller may have retained a previous edge across a selection change.
  onPin(edge)
  return () => {
    cancelAnimationFrame(frame)
    observer?.disconnect()
    mutations?.disconnect()
    nav.removeEventListener("scroll", schedule, true)
    delete nav.dataset.selectedSticky
    nav.style.removeProperty("--selected-sticky-top")
    nav.style.removeProperty("--selected-sticky-left")
    nav.style.removeProperty("--selected-sticky-width")
  }
}
