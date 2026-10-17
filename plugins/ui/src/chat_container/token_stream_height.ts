/** Presentation floor owned by exactly one live token stream, not the page.
 * Only an incoming token frame may raise this row's minimum height.
 * Other rows, tool updates, activity and historical content stay auto-height.
 */
export function createTokenStreamHeight(node: Pick<HTMLElement, "scrollHeight" | "style">) {
  let ownerId: string | null = null
  let lastFrame = -1
  let maximum = 0
  return {
    capture(token: { ownerId: string; frame: number } | undefined): void {
      if (!token) {
        if (ownerId !== null) node.style.removeProperty("min-height")
        ownerId = null
        lastFrame = -1
        maximum = 0
        return
      }
      if (ownerId !== token.ownerId) {
        node.style.removeProperty("min-height")
        ownerId = token.ownerId
        lastFrame = -1
        maximum = 0
      }
      if (token.frame <= lastFrame) return
      lastFrame = token.frame
      const measured = Math.ceil(node.scrollHeight)
      if (!Number.isFinite(measured) || measured <= maximum) return
      maximum = measured
      node.style.minHeight = `${maximum}px`
    },
  }
}
