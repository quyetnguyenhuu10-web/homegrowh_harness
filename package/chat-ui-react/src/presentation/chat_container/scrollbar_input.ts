import type { ScrollbarReaderInput } from "./scrollbar_input.contract.js"

/** Own the transparent hit surface over the browser-painted scrollbar.
 * Chromium's native thumb drag consumes pointermove and retains an absolute
 * drag origin across scrollTop corrections. Relative captured-pointer deltas
 * instead remain valid when a history page replaces the mounted window.
 * The viewport and native painted scrollbar remain unchanged. */
export function attachScrollbarInput(
  viewport: HTMLDivElement, surface: HTMLElement,
  size: () => { clientHeight: number; scrollHeight: number; maximum: number },
  input: (event: ScrollbarReaderInput) => void,
): () => void {
  let pointer: number | null = null
  let lastY = 0
  const clearPointerFocus = () => { delete viewport.dataset.scrollbarPointerFocus }
  const step = (delta: number) => {
    if (!delta) return
    const current = size()
    const thumb = Math.min(current.clientHeight, Math.max(18,
      current.clientHeight * current.clientHeight / Math.max(1, current.scrollHeight)))
    const travel = Math.max(1, current.clientHeight - thumb)
    viewport.scrollTop = Math.max(0, viewport.scrollTop + delta * current.maximum / travel)
    input({ phase: "move", direction: delta < 0 ? "older" : "newer" })
  }
  const begin = (event: PointerEvent) => {
    if (event.button !== 0 || event.pointerType === "touch" || pointer !== null || size().maximum <= 0) return
    event.preventDefault()
    pointer = event.pointerId
    lastY = event.clientY
    surface.setPointerCapture(pointer)
    surface.dataset.dragging = "true"
    // Programmatic focus can inherit Chromium's keyboard focus-visible state.
    viewport.dataset.scrollbarPointerFocus = "true"
    viewport.focus({ preventScroll: true })
    input({ phase: "begin" })
    const current = size(), box = surface.getBoundingClientRect()
    const thumb = Math.min(current.clientHeight, Math.max(18,
      current.clientHeight * current.clientHeight / Math.max(1, current.scrollHeight)))
    const thumbTop = box.top + viewport.scrollTop / Math.max(1, current.maximum) * (current.clientHeight - thumb)
    // Preserve page-up/page-down clicks outside the thumb. Subsequent drag
    // movement remains relative to the resulting reading position.
    if (event.clientY < thumbTop - 3 || event.clientY > thumbTop + thumb + 3) {
      const direction = event.clientY < thumbTop ? "older" : "newer"
      viewport.scrollTop = Math.max(0, viewport.scrollTop + (direction === "older" ? -1 : 1) * current.clientHeight)
      input({ phase: "move", direction })
    }
  }
  const move = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return
    event.preventDefault()
    const delta = event.clientY - lastY
    lastY = event.clientY
    step(delta)
  }
  const end = (event: PointerEvent) => {
    if (event.pointerId !== pointer) return
    const id = pointer
    pointer = null
    delete surface.dataset.dragging
    if (surface.hasPointerCapture(id)) surface.releasePointerCapture(id)
    input({ phase: "end" })
  }
  surface.addEventListener("pointerdown", begin)
  surface.addEventListener("pointermove", move)
  surface.addEventListener("pointerup", end)
  surface.addEventListener("pointercancel", end)
  surface.addEventListener("lostpointercapture", end)
  viewport.addEventListener("blur", clearPointerFocus)
  viewport.addEventListener("keydown", clearPointerFocus)
  return () => {
    surface.removeEventListener("pointerdown", begin)
    surface.removeEventListener("pointermove", move)
    surface.removeEventListener("pointerup", end)
    surface.removeEventListener("pointercancel", end)
    surface.removeEventListener("lostpointercapture", end)
    viewport.removeEventListener("blur", clearPointerFocus)
    viewport.removeEventListener("keydown", clearPointerFocus)
    clearPointerFocus()
    delete surface.dataset.dragging
    if (pointer !== null && surface.hasPointerCapture(pointer)) surface.releasePointerCapture(pointer)
    pointer = null
  }
}
