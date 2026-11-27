import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron"
import { resolve } from "node:path"
import type { Result } from "@hh/desktop-protocol/types"
import updateCss from "../../renderer/src/desktop_update.css"

/** The update dialog is a native child BrowserWindow. A Host DOM dialog cannot
 * paint above sibling WebContentsViews; a native child window can. Existing
 * native ChatContainer views stay visible, live and untouched underneath the
 * transparent dimming layer. The Host preload remains the only update state
 * machine; this child is solely its disposable presentation. */
export function registerDesktopUpdateNativeOwner(deps: {
  window: BrowserWindow
  assertParentSender(event: IpcMainInvokeEvent): void
  resultError(cause: unknown, operation: string): Result
}) {
  const parent = deps.window
  let child: BrowserWindow | null = null
  let desiredOpen = false
  let ready = false
  let disposed = false
  let html = ""

  const markup = `<!doctype html><html lang="vi"><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none';">
    <style>
      html,body { width:100%;height:100%;margin:0;overflow:hidden;background:transparent; }
      ${updateCss}
    </style></head><body>
      <section id="hh-host-update-popup" role="dialog" aria-modal="true"
        aria-label="Cập nhật Harness"></section>
    </body></html>`
  const bounds = () => {
    const { x, y, width, height } = parent.getContentBounds()
    const header = Math.min(44, height)
    return { x, y: y + header, width: Math.max(1, width),
      height: Math.max(1, height - header) }
  }
  const layout = () => {
    if (child && !child.isDestroyed() && !parent.isDestroyed())
      child.setBounds(bounds())
  }
  const close = () => {
    desiredOpen = false
    ready = false
    const old = child
    child = null
    if (old && !old.isDestroyed()) old.destroy()
  }
  const create = () => {
    const popup = new BrowserWindow({
      parent, modal: true, frame: false, transparent: true, backgroundColor: "#00000000",
      show: false, skipTaskbar: true, resizable: false, minimizable: false,
      maximizable: false, fullscreenable: false, movable: false,
      webPreferences: {
        preload: resolve(__dirname, "desktop_update_overlay_preload.cjs"),
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, backgroundThrottling: false,
      },
    })
    child = popup
    ready = false
    popup.setMenu(null)
    layout()
    popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    popup.webContents.on("will-navigate", event => event.preventDefault())
    popup.once("closed", () => {
      if (child !== popup) return
      child = null
      ready = false
      desiredOpen = false
      if (!parent.isDestroyed()) parent.webContents.send("desktop:update-overlay-action", "close")
    })
    void popup.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(markup))
      .catch(() => { if (child === popup) close() })
  }
  const present = (event: IpcMainInvokeEvent, value: unknown): Result<true> => {
    try {
      deps.assertParentSender(event)
      if (disposed || parent.isDestroyed()) throw Error("Update overlay owner disposed")
      if (!value || typeof value !== "object" || Array.isArray(value)
        || typeof (value as { open?: unknown }).open !== "boolean"
        || typeof (value as { html?: unknown }).html !== "string"
        || (value as { html: string }).html.length > 512 * 1024)
        throw Error("Invalid Host update dialog presentation")
      const state = value as { open: boolean; html: string }
      desiredOpen = state.open
      html = state.open ? state.html : ""
      if (!desiredOpen) close()
      else if (!child || child.isDestroyed()) create()
      else if (ready) child.webContents.send("desktop:update-overlay-html", html)
      return { value: true, error: null }
    } catch (cause) {
      return deps.resultError(cause, "update_overlay_present") as Result<true>
    }
  }
  const onReady = (event: Electron.IpcMainEvent) => {
    if (!desiredOpen || !child || child.isDestroyed()
      || event.sender !== child.webContents) return
    ready = true
    child.webContents.send("desktop:update-overlay-html", html)
  }
  const onPainted = (event: Electron.IpcMainEvent) => {
    if (!desiredOpen || !child || child.isDestroyed()
      || event.sender !== child.webContents) return
    layout()
    if (!child.isVisible()) child.show()
  }
  const onAction = (event: Electron.IpcMainEvent, action: unknown) => {
    if (!child || child.isDestroyed() || event.sender !== child.webContents
      || !["close", "action", "copy"].includes(String(action))) return
    if (!parent.isDestroyed()) parent.webContents.send("desktop:update-overlay-action", action)
  }
  const destroy = () => {
    if (disposed) return
    disposed = true
    close()
    ipcMain.removeHandler("desktop:update-native-overlay")
    ipcMain.removeListener("desktop:update-overlay-ready", onReady)
    ipcMain.removeListener("desktop:update-overlay-painted", onPainted)
    ipcMain.removeListener("desktop:update-overlay-control", onAction)
    parent.removeListener("move", layout)
    parent.removeListener("resize", layout)
    parent.removeListener("restore", layout)
    parent.removeListener("maximize", layout)
  }
  ipcMain.handle("desktop:update-native-overlay", present)
  ipcMain.on("desktop:update-overlay-ready", onReady)
  ipcMain.on("desktop:update-overlay-painted", onPainted)
  ipcMain.on("desktop:update-overlay-control", onAction)
  parent.on("move", layout)
  parent.on("resize", layout)
  parent.on("restore", layout)
  parent.on("maximize", layout)
  parent.once("closed", destroy)
  return { destroy }
}
