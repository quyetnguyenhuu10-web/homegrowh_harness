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
