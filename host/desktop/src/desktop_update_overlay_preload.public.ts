import { ipcRenderer } from "electron"

/** Presentation-only preload. No update, filesystem, network or Chat Surface
 * authority lives here: each control returns a fixed action to the parent Host. */
const controls: Record<string, string> = {
  "hh-host-update-close": "close",
  "hh-host-update-action": "action",
  "hh-host-update-error-copy": "copy",
}
const sendControl = (action: string) =>
  ipcRenderer.send("desktop:update-overlay-control", action)

const initialize = () => {
  const root = document.getElementById("hh-host-update-popup")
  if (!root) return
  root.addEventListener("click", event => {
    const target = event.target as Element | null
    const button = target?.closest?.("button[id]") as HTMLButtonElement | null
    if (!button || button.disabled) return
    const action = controls[button.id]
    if (action) sendControl(action)
  })
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault()
      sendControl("close")
    }
  })
  ipcRenderer.on("desktop:update-overlay-html", (_event, value: unknown) => {
    if (typeof value !== "string" || value.length > 512 * 1024) return
    const focused = document.activeElement?.id
    root.innerHTML = value
    const toFocus = focused && document.getElementById(focused)
      || document.getElementById("hh-host-update-action")
      || document.getElementById("hh-host-update-close")
    if (toFocus instanceof HTMLElement && !("disabled" in toFocus && toFocus.disabled))
      toFocus.focus()
    requestAnimationFrame(() => ipcRenderer.send("desktop:update-overlay-painted"))
  })
  ipcRenderer.send("desktop:update-overlay-ready")
}
if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", initialize, { once: true })
else initialize()
