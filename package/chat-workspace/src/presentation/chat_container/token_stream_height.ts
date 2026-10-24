/** Presentation floor owned by exactly one live token stream, not the page.
 * Only an incoming token frame may raise this row's minimum height.
 * Other rows, tool updates, activity and historical content stay auto-height.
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

/** One mounted ChatContainer owns this read/write phase. Child layout effects
 * enqueue token floors; the commit microtask reads all heights BEFORE writing
 * any floor, avoiding a forced transcript layout between thinking and reply.
 * It runs before paint, with no animation-frame delay to the monotonic floor.
 */
export function createTokenStreamHeightBatch() {
  const pending = new Map<ReturnType<typeof createTokenStreamHeight>, Parameters<CaptureTokenHeight>[1]>()
  let scheduled = false, generation = 0
  const capture: CaptureTokenHeight = (height, token) => {
    pending.set(height, token)
    if (scheduled) return
    scheduled = true
    const current = generation
    queueMicrotask(() => {
      if (current !== generation) return
      scheduled = false
      const owners = [...pending].filter(([owner, frame]) => owner.prepare(frame)).map(([owner]) => owner)
      pending.clear()
      const sizes = owners.map(owner => owner.measure())
      owners.forEach((owner, index) => owner.apply(sizes[index]))
    })
  }
  return { capture, clear() { generation++; scheduled = false; pending.clear() } }
}
