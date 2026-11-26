import { WebContentsView, type BrowserWindow } from "electron"

/** Allocate a native document rectangle. Transparent corners expose the
 * existing Host frame rather than painting a second rectangular frame. */
export function createNativeDocumentOwner(window: BrowserWindow, input: {
  url: string; partition: string; preload: string; failed(cause: unknown): void
}) {
  const view = new WebContentsView({ webPreferences: {
    preload: input.preload, partition: input.partition, contextIsolation: true,
    sandbox: true, nodeIntegration: false, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false, backgroundThrottling: false,
  } })
  const guest = view.webContents
  let attached = false, closed = false
  view.setBackgroundColor("#00000000")
  view.setVisible(false)
  guest.setWindowOpenHandler(() => ({ action: "deny" }))
  guest.session.setPermissionRequestHandler((_sender, _permission, done) => done(false))
  guest.on("will-navigate", event => event.preventDefault())
  guest.on("will-redirect", event => event.preventDefault())
  guest.on("render-process-gone", (_event, details) => {
    if (!closed) input.failed(new Error("Workspace renderer exited: " + details.reason))
  })
  guest.once("destroyed", () => {
    if (!closed) input.failed(new Error("Workspace renderer destroyed"))
  })
  const geometry = (rect: unknown) => {
    if (closed || window.isDestroyed() || !rect || typeof rect !== "object")
      throw new Error("Workspace native view is unavailable")
    const { x, y, width, height } = rect as Record<string, unknown>
    if (![x, y, width, height].every(n => typeof n === "number" && Number.isFinite(n))
      || Number(width) < 0 || Number(height) < 0)
      throw new Error("Invalid workspace bounds")
    const zoom = window.webContents.getZoomFactor()
    const bounds = window.getContentBounds()
    // Same inward rounding as the original native ChatContainer owner.
    // Rounding to nearest can cover a fractional-DPI Host border.
    const left = Math.max(0, Math.min(bounds.width, Math.ceil(Number(x) * zoom)))
    const top = Math.max(0, Math.min(bounds.height, Math.ceil(Number(y) * zoom)))
    const right = Math.max(left, Math.min(bounds.width, Math.floor((Number(x) + Number(width)) * zoom)))
    const bottom = Math.max(top, Math.min(bounds.height, Math.floor((Number(y) + Number(height)) * zoom)))
    if (!attached) {
      attached = true
      window.contentView.addChildView(view)
      void guest.loadURL(input.url).catch(cause => { if (!closed) input.failed(cause) })
    }
    const visible = right > left && bottom > top
    if (visible) view.setBounds({ x: left, y: top, width: right - left, height: bottom - top })
    view.setVisible(visible)
    return true
  }
  return { view, guest, geometry, close() {
    if (closed) return
    closed = true
    if (attached && !window.isDestroyed()) window.contentView.removeChildView(view)
    if (!guest.isDestroyed()) guest.close({ waitForBeforeUnload: false })
  } }
}
