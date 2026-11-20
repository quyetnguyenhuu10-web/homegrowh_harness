/** Presentation-only percentage sweep. Keep one Animation across repaints and
 * accelerate its remaining pass, like tool headings (2400ms -> 550ms/pass).
 * No quota requests, account state or Chat Workspace dependencies live here. */
const RUNNING_MS = 2400
const FINISH_MS = 550

export function createQuotaSweep(node: HTMLElement) {
  let animation: Animation | null = null
  let mode: "idle" | "running" | "finishing" = "idle"
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false, generation = 0
  const motion = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)") : null
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const stop = () => {
    generation++
    clearTimer()
    if (animation) { animation.onfinish = null; animation.cancel(); animation = null }
    mode = "idle"
    delete node.dataset.refreshing
    delete node.dataset.finishing
  }
  const start = () => {
    if (disposed || mode === "running") return
    generation++
    clearTimer()
    mode = "running"
    node.dataset.refreshing = "true"
    delete node.dataset.finishing
    if (motion?.matches) { stop(); return }
    if (animation) {
      animation.onfinish = null
      animation.effect?.updateTiming({ iterations: Infinity })
      animation.updatePlaybackRate(1)
    } else if (typeof node.animate === "function") {
      // A script-owned Animation survives moving this same percentage node
      // through a panel repaint; a newly-created CSS animation would restart.
      animation = node.animate([
        { backgroundPosition: "calc(-1 * var(--cw-quota-sweep-band)) 0, 0 0" },
        { backgroundPosition: "calc(100% + var(--cw-quota-sweep-band)) 0, 0 0" },
      ], { duration: RUNNING_MS, iterations: Infinity, easing: "linear" })
    }
  }
  const reduceMotion = () => { if (motion?.matches) stop() }
  motion?.addEventListener("change", reduceMotion)
  return {
    start,
    finish() {
      if (disposed || mode === "finishing") return
      // A first/very fast read has no old percentage yet. Give its new value
      // one accelerated pass rather than inventing an extra loading delay.
      if (mode === "idle") start()
      if (!animation || motion?.matches) { stop(); return }
      mode = "finishing"
      node.dataset.finishing = "true"
      const current = animation, cycle = generation
      const time = typeof current.currentTime === "number" && Number.isFinite(current.currentTime)
        ? Math.max(0, current.currentTime) : 0
      const phase = time % RUNNING_MS
      const rate = RUNNING_MS / FINISH_MS
      const done = () => {
        if (!disposed && generation === cycle && mode === "finishing" && animation === current) stop()
      }
      current.onfinish = done
      // End at the next boundary, keeping currentTime and the current phase.
      current.effect?.updateTiming({ iterations: Math.floor(time / RUNNING_MS) + 1 })
      current.updatePlaybackRate(rate)
      // Same bounded safety path as tool headings when an animation event is lost.
      timer = setTimeout(done, (RUNNING_MS - phase) / rate + 40)
    },
    dispose() {
      disposed = true
      motion?.removeEventListener("change", reduceMotion)
      stop()
    },
  }
}
