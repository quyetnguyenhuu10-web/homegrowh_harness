/** Host owns only the allocation of its center and Extensions outlets. */
export function installHostLayoutOwner(shell: HTMLElement): () => void {
  const panel = shell.querySelector<HTMLElement>("#hh-host-panel")!
  const handle = shell.querySelector<HTMLElement>(".hh-right-panel-split")!
  const key = "hh.ui.rightPanel.width"
  let preference = 480, width = 480
  try { const saved = Number(localStorage.getItem(key)); if (Number.isFinite(saved) && saved > 0) preference = saved }
  catch { /* Optional presentation preference. */ }
  const maximum = () => Math.max(0, shell.clientWidth - Math.min(560, Math.round(shell.clientWidth * .55)))
  const clamp = (value: number) => Math.max(Math.min(480, maximum()), Math.min(maximum(), Math.round(value)))
  const allocate = () => {
    width = clamp(preference)
    // Keep the mounted extension at its full content width throughout the
    // reveal. Only the Host-owned outer clip/Chat reservation animates.
    const contentWidth = Math.max(0, width - 50)
    const railWidth = panel.dataset.railVisible === "true" ? 50 : 0
    const visibleWidth = (panel.dataset.panelPhase === "closed" ? 0 : contentWidth) + railWidth
    shell.style.setProperty("--hh-right-panel-content-width", `${contentWidth}px`)
    shell.style.setProperty("--hh-right-panel-visible-width", `${visibleWidth}px`)
    handle.setAttribute("aria-valuenow", String(width))
  }
  let active: { id: number; offset: number } | null = null
  let pending: number | null = null, frame = 0
  const flush = () => {
    cancelAnimationFrame(frame); frame = 0
    if (!active || pending === null) return
    preference = clamp(shell.getBoundingClientRect().right - pending - active.offset +
      (panel.dataset.railVisible === "true" ? 0 : 50))
    pending = null; allocate()
  }
  const persist = () => { try { localStorage.setItem(key, String(preference)) } catch { /* Optional preference. */ } }
  const down = (event: PointerEvent) => {
    if (event.button !== 0 || active) return
    shell.dataset.panelResizing = "true"
    active = { id: event.pointerId, offset: shell.getBoundingClientRect().right - event.clientX - panel.getBoundingClientRect().width }
    handle.setPointerCapture(event.pointerId); event.preventDefault()
  }
  const move = (event: PointerEvent) => {
    if (active?.id !== event.pointerId) return
    pending = event.clientX
    if (!frame) frame = requestAnimationFrame(flush)
  }
  const end = (event: PointerEvent) => {
    if (active?.id !== event.pointerId) return
    flush(); active = null
    delete shell.dataset.panelResizing
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId)
    persist()
  }
  const keyboard = (event: KeyboardEvent) => {
    const next = event.key === "ArrowLeft" ? width + 16 : event.key === "ArrowRight" ? width - 16
      : event.key === "Home" ? 480 : event.key === "End" ? maximum() : null
    if (next === null) return
    event.preventDefault(); preference = clamp(next); allocate(); persist()
  }
  handle.addEventListener("pointerdown", down); handle.addEventListener("pointermove", move)
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(name, end as EventListener)
  handle.addEventListener("keydown", keyboard)
  const resize = new ResizeObserver(allocate); resize.observe(shell)
  const state = new MutationObserver(allocate)
  state.observe(panel, { attributes: true, attributeFilter: ["data-panel-phase", "data-rail-visible"] })
  allocate()
  return () => {
    cancelAnimationFrame(frame); pending = null
    delete shell.dataset.panelResizing
    const pointer = active; active = null
    if (pointer && handle.hasPointerCapture(pointer.id)) handle.releasePointerCapture(pointer.id)
    resize.disconnect(); state.disconnect()
    handle.removeEventListener("pointerdown", down); handle.removeEventListener("pointermove", move)
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) handle.removeEventListener(name, end as EventListener)
    handle.removeEventListener("keydown", keyboard)
  }
}
