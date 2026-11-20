/**
 * @shared-leaf-reason: The independent Thinking row and the main transcript
 * Reply row both own a transient, monotonic DOM height floor for exactly one
 * token stream. This self-contained measurement primitive has no React,
 * Session or cross-row scheduling state and must have one implementation.
 * @shared-leaf-alternatives: Each row cannot depend on the other's lifecycle;
 * duplicating the floor/stream-generation policy risks different UI heights.
 * The ChatContainer Public alone coordinates the multi-row batch.
 */
export function createTokenStreamHeight(node: Pick<HTMLElement, "scrollHeight" | "style">) {
  let ownerId: string | null = null
  let lastFrame = -1
  let maximum = 0
  const owner = {
    prepare(token: { ownerId: string; frame: number } | undefined): boolean {
      if (!token) {
        if (ownerId !== null) node.style.removeProperty("min-height")
        ownerId = null
        lastFrame = -1
        maximum = 0
        return false
      }
      if (ownerId !== token.ownerId) {
        node.style.removeProperty("min-height")
        ownerId = token.ownerId
        lastFrame = -1
        maximum = 0
      }
      if (token.frame <= lastFrame) return false
      lastFrame = token.frame
      return true
    },
    measure: () => node.scrollHeight,
    apply(value: number): void {
      const measured = Math.ceil(value)
      if (!Number.isFinite(measured) || measured <= maximum) return
      maximum = measured
      node.style.minHeight = `${maximum}px`
    },
    capture(token: { ownerId: string; frame: number } | undefined): void {
      if (owner.prepare(token)) owner.apply(owner.measure())
    },
  }
  return owner
}

export type CaptureTokenHeight = (height: ReturnType<typeof createTokenStreamHeight>,
  token: { ownerId: string; frame: number } | undefined) => void
