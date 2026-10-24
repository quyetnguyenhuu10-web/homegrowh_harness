/** This mounted workspace owns navigation width, pointer capture and observers. */
export function installConversationSplitter(frame: HTMLElement): () => void {
  const navigation = frame.querySelector<HTMLElement>(".left-panel-host")!
  const handle = frame.querySelector<HTMLElement>(".hh-navigation-split")!
  const key = "hh.ui.navigation.width"
  let preference = 280, width = 280
  try { const saved = Number(localStorage.getItem(key)); if (Number.isFinite(saved) && saved > 0) preference = saved }
  catch { /* Optional presentation preference. */ }
  const maximum = () => Math.max(180, Math.min(520, frame.clientWidth - 56 - 326))
  const clamp = (value: number) => Math.max(180, Math.min(maximum(), Math.round(value)))
  const allocate = () => {
    width = clamp(preference)
    frame.style.setProperty("--hh-navigation-width", `${width}px`)
    handle.setAttribute("aria-valuemin", "180")
    handle.setAttribute("aria-valuemax", String(maximum()))
    handle.setAttribute("aria-valuenow", String(width))
  }
  let active: { id: number; offset: number } | null = null
  let pending: number | null = null, animation = 0
  const flush = () => {
    cancelAnimationFrame(animation); animation = 0
    if (!active || pending === null) return
    preference = clamp(pending - frame.getBoundingClientRect().left - 56 - active.offset)
    pending = null; allocate()
  }
  const persist = () => { try { localStorage.setItem(key, String(preference)) } catch { /* Optional preference. */ } }
  const down = (event: PointerEvent) => {
    if (event.button !== 0 || active) return
    frame.dataset.navigationResizing = "true"
    active = { id: event.pointerId, offset: event.clientX - frame.getBoundingClientRect().left - 56
      - navigation.getBoundingClientRect().width }
    handle.setPointerCapture(event.pointerId); event.preventDefault()
  }
  const move = (event: PointerEvent) => {
    if (active?.id !== event.pointerId) return
    pending = event.clientX
    if (!animation) animation = requestAnimationFrame(flush)
  }
  const end = (event: PointerEvent) => {
    if (active?.id !== event.pointerId) return
    flush(); active = null
    delete frame.dataset.navigationResizing
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId)
    persist()
  }
  const keyboard = (event: KeyboardEvent) => {
    const next = event.key === "ArrowLeft" ? width - 16 : event.key === "ArrowRight" ? width + 16
      : event.key === "Home" ? 180 : event.key === "End" ? maximum() : null
    if (next === null) return
    event.preventDefault(); preference = clamp(next); allocate(); persist()
  }
  handle.addEventListener("pointerdown", down); handle.addEventListener("pointermove", move)
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(name, end as EventListener)
  handle.addEventListener("keydown", keyboard)
  const resize = new ResizeObserver(allocate); resize.observe(frame); allocate()
  return () => {
    cancelAnimationFrame(animation); pending = null
    delete frame.dataset.navigationResizing
    const pointer = active; active = null
    if (pointer && handle.hasPointerCapture(pointer.id)) handle.releasePointerCapture(pointer.id)
    resize.disconnect()
    handle.removeEventListener("pointerdown", down); handle.removeEventListener("pointermove", move)
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) handle.removeEventListener(name, end as EventListener)
    handle.removeEventListener("keydown", keyboard)
  }
}
