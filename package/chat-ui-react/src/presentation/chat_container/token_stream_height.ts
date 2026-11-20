/** The ChatContainer Public owns cross-row scheduling; row measurement is a
 * separate shared primitive consumed independently by Thinking and Reply. */
import type { createTokenStreamHeight, CaptureTokenHeight } from "./token_stream_height.shared_leaf.js"
export { createTokenStreamHeight } from "./token_stream_height.shared_leaf.js"
export type { CaptureTokenHeight } from "./token_stream_height.shared_leaf.js"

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
