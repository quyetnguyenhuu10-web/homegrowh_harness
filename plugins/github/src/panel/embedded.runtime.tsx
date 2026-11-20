import { createElement } from "react"
import type { ComponentType } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import type { GitPanelProps } from "./panel_view.contract.js"

/** This embedded runtime creates and destroys the sole divider together with
 * its React root. All pointer captures, resize observers and saved widths
 * have the same owner and teardown boundary. */
function installPanelDividerOwner(): () => void {
  const divider = document.getElementById("hh-panel-divider")
  const body = document.getElementById("hh-panel-main")
  if (!divider || !body) throw Error("Host Git frame divider is missing")
  const key = "hh.desktop.panel.explorer.width"
  const read = () => {
    try {
      const value = Number(localStorage.getItem(key))
      return Number.isFinite(value) && value > 0 ? value : 250
    } catch { return 250 }
  }
  let preferred = read()
  let width = preferred
  let pointer: { id: number; offset: number } | null = null
  let nextX: number | null = null
  let frame = 0
  const geometry = () => body.getBoundingClientRect()
  const limits = () => {
    const available = geometry().width
    const min = Math.min(240, Math.max(0, available - 180))
    return { available, min, max: Math.max(min, available - 180) }
  }
  const apply = () => {
    const { available, min, max } = limits()
    if (available <= 0) return
    width = Math.max(min, Math.min(max, Math.round(preferred)))
    body.style.setProperty("--hh-panel-tree-width", width + "px")
    divider.setAttribute("aria-valuenow", String(width))
    divider.setAttribute("aria-valuemin", String(min))
    divider.setAttribute("aria-valuemax", String(max))
  }
  const persist = () => {
    try { localStorage.setItem(key, String(preferred)) }
    catch { /* Optional preference, no effect on presentation. */ }
  }
  const flush = () => {
    frame = 0
    if (!pointer || nextX === null) return
    const x = nextX
    nextX = null
    const { min, max } = limits()
    preferred = Math.max(min, Math.min(max, geometry().right - x - pointer.offset))
    apply()
  }
  const down = (event: PointerEvent) => {
    if (event.button !== 0 || pointer) return
    pointer = { id: event.pointerId, offset: geometry().right - event.clientX - width }
    divider.setPointerCapture(event.pointerId)
    event.preventDefault()
  }
  const move = (event: PointerEvent) => {
    if (pointer?.id !== event.pointerId) return
    nextX = event.clientX
    if (!frame) frame = requestAnimationFrame(flush)
  }
  const up = (event: PointerEvent) => {
    if (pointer?.id !== event.pointerId) return
    if (frame) cancelAnimationFrame(frame)
    flush()
    pointer = null
    if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId)
    persist()
  }
  const keydown = (event: KeyboardEvent) => {
    const { min, max } = limits()
    switch (event.key) {
      case "ArrowLeft": preferred += 16; break
      case "ArrowRight": preferred -= 16; break
      case "Home": preferred = min; break
      case "End": preferred = max; break
      default: return
    }
    event.preventDefault()
    preferred = Math.max(min, Math.min(max, preferred))
    apply(); persist()
  }
  divider.addEventListener("pointerdown", down)
  divider.addEventListener("pointermove", move)
  divider.addEventListener("pointerup", up)
  divider.addEventListener("pointercancel", up)
  divider.addEventListener("lostpointercapture", up)
  divider.addEventListener("keydown", keydown)
  const observer = new ResizeObserver(apply)
  observer.observe(body)
  apply()
  return () => {
    observer.disconnect()
    if (frame) cancelAnimationFrame(frame)
    divider.removeEventListener("pointerdown", down)
    divider.removeEventListener("pointermove", move)
    divider.removeEventListener("pointerup", up)
    divider.removeEventListener("pointercancel", up)
    divider.removeEventListener("lostpointercapture", up)
    divider.removeEventListener("keydown", keydown)
  }
}

// Heavy view runtime is intentionally absent from embedded.ts (the boot).
// The Public owner supplies its one renderer here after the skeleton is ready.
export function registerEmbeddedGitRuntime(GitPanel: ComponentType<GitPanelProps>): void {
window.hhGitPanelRuntime = {
  mount(frame, onInitialStatus, publishOverview) {
    const disposeDivider = installPanelDividerOwner()
    const element = frame.querySelector("#hh-panel-react-root")
    if (!element) { disposeDivider(); throw Error("Git runtime mount root is missing") }
    const root = createRoot(element)
    // Register the Host repository subscription before returning from mount;
    // a parked/closed view must not receive a late React commit.
    flushSync(() => root.render(createElement(GitPanel, {
      setLayoutMode(mode: "split" | "fallback") { frame.dataset.content = mode },
      onInitialStatus,
      publishOverview,
    })))
    return () => {
      root.unmount()
      disposeDivider()
    }
  },
}
}
