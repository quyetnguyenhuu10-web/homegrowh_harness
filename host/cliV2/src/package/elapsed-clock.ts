import type { MutableChatRenderBuffer, ChatRenderBufferMutation } from "../../../../plugins/tui/src/index.js"

/** Host-owned clock for visible in-progress compaction. Thinking is displayed
 * only after the reasoning_snapshot with its persisted elapsed seconds. */
export function createElapsedClock(
  renderBuffer: MutableChatRenderBuffer,
  now: () => number = Date.now,
): { refresh(): void; dispose(): void } {
  let timer: ReturnType<typeof setInterval> | null = null
  let updating = false

  const runningItems = () => renderBuffer.snapshot().filter((item) =>
    item.type === "tool" && item.name === "summary" && item.payload.status === "running",
  )

  const tick = () => {
    if (updating) return
    const timestamp = now()
    const mutations: ChatRenderBufferMutation[] = []
    for (const item of runningItems()) {
      if (item.id === undefined) continue
      if (item.type === "tool" && item.name === "summary" && item.payload.status === "running") {
        const seconds = Math.max(0, Math.floor((timestamp - item.payload.startedAtMs) / 1000))
        if (seconds !== item.payload.seconds) mutations.push({
          type: "update", id: item.id, item: { ...item, payload: { ...item.payload, seconds } },
        })
      }
    }

    if (mutations.length === 0) return
    updating = true
    try {
      renderBuffer.batch(mutations)
    } finally {
      updating = false
    }
  }

  const refresh = () => {
    if (runningItems().length === 0) {
      if (timer !== null) clearInterval(timer)
      timer = null
      return
    }
    tick()
    if (timer !== null) return
    timer = setInterval(tick, 250)
    timer.unref?.()
  }

  const unsubscribe = renderBuffer.subscribe(refresh)
  refresh()
  return {
    refresh,
    dispose() {
      unsubscribe()
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}
