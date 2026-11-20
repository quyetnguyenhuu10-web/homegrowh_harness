const { app, BrowserWindow, WebContentsView, ipcMain, screen } = require("electron")
const path = require("node:path")
const fs = require("node:fs")

const mode = process.argv.includes("--mode=isolated") ? "isolated" : "current"
const smoke = process.argv.includes("--smoke")
const smokeVisible = process.argv.includes("--smoke-visible")
const tile = process.argv.includes("--tile")
const ids = ["codex", "gemini", "claude"]
let windowRef = null
const views = new Map()
let level = 3
let emergencyTimer = null

function saneRect(rect, win) {
  if (!rect || typeof rect !== "object") return null
  const vals = [rect.x, rect.y, rect.width, rect.height]
  if (!vals.every(n => typeof n === "number" && Number.isFinite(n))) return null
  const bounds = win.getContentBounds()
  const left = Math.max(0, Math.min(bounds.width, Math.round(rect.x)))
  const top = Math.max(0, Math.min(bounds.height, Math.round(rect.y)))
  const right = Math.max(left, Math.min(bounds.width, Math.round(rect.x + rect.width)))
  const bottom = Math.max(top, Math.min(bounds.height, Math.round(rect.y + rect.height)))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function sendPids() {
  if (!windowRef || windowRef.isDestroyed()) return
  const pids = { host: windowRef.webContents.getOSProcessId() }
  for (const [id, view] of views)
    pids[id] = view.webContents.isDestroyed() ? null : view.webContents.getOSProcessId()
  windowRef.webContents.send("demo:pids", pids)
  if (smoke) console.log("RENDERER_PIDS " + JSON.stringify(pids))
}

app.whenReady().then(async () => {
  const area = screen.getPrimaryDisplay().workArea
  const sideBySide = tile && area.width >= 1800
  const width = sideBySide ? Math.floor(area.width / 2) : Math.min(1450, area.width)
  const height = Math.min(930, area.height)
  windowRef = new BrowserWindow({
    title: mode === "current" ? "DEMO A | Shared React Portal" : "DEMO B | Separate WebContentsView",
    width, height, minWidth: 800, minHeight: 620,
    ...(sideBySide ? { x: mode === "current" ? area.x : area.x + Math.floor(area.width / 2),
      y: area.y } : {}),
    show: !smoke || smokeVisible, backgroundColor: "#101117", autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  })
  windowRef.setMenu(null)
  const host = windowRef.webContents
  host.setWindowOpenHandler(() => ({ action: "deny" }))
  function stopStress() {
    level = 0
    if (emergencyTimer) clearTimeout(emergencyTimer)
    emergencyTimer = null
    if (!host.isDestroyed()) host.send("demo:emergency-stop")
    for (const view of views.values())
      if (!view.webContents.isDestroyed()) view.webContents.send("demo:level", 0)
  }
  host.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && input.key === "F9") {
      event.preventDefault()
      stopStress()
    }
  })

  ipcMain.on("demo:geometry", (event, geometries) => {
    if (mode !== "isolated" || event.sender !== host || !geometries || typeof geometries !== "object") return
    for (const id of ids) {
      const view = views.get(id)
      if (!view) continue
      const box = geometries[id]
      const bounds = saneRect(box, windowRef)
      const visible = bounds && bounds.width > 0 && bounds.height > 0 && box.visible === true
      if (visible) view.setBounds(bounds)
      view.setVisible(!!visible)
    }
  })
  ipcMain.on("demo:level", (event, next) => {
    if (event.sender !== host || !Number.isInteger(next) || next < 0 || next > 4) return
    level = next
    if (emergencyTimer) clearTimeout(emergencyTimer)
    emergencyTimer = next >= 4 ? setTimeout(stopStress, 30000) : null
    for (const view of views.values())
      if (!view.webContents.isDestroyed()) view.webContents.send("demo:level", level)
  })

  if (mode === "isolated") {
    for (const id of ids) {
      // Separate in-memory session partitions force distinct renderer SiteInstances.
      // This is not a BrowserWindow or OS-level popup; it is a native child view.
      const view = new WebContentsView({
        webPreferences: {
          preload: path.join(__dirname, "pane-preload.cjs"),
          sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
          partition: "temp:chat-demo-" + process.pid + "-" + id,
        },
      })
      views.set(id, view)
      windowRef.contentView.addChildView(view)
      view.setVisible(false)
      view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
      view.webContents.on("before-input-event", (event, input) => {
        if (input.type === "keyDown" && input.key === "F9") {
          event.preventDefault()
          stopStress()
        }
      })
      view.webContents.on("did-finish-load", () => {
        view.webContents.send("demo:level", level)
        sendPids()
      })
      view.webContents.on("console-message", event => {
        if (smoke && event.message?.includes("DEMO-READY")) console.log(id + " " + event.message)
      })
      void view.webContents.loadFile(path.join(__dirname, "pane.html"), { query: { pane: id } })
    }
  }

  host.on("did-finish-load", sendPids)
  await windowRef.loadFile(path.join(__dirname, mode + ".html"))
  sendPids()
  if (smoke) {
    const out = path.join(__dirname, "artifacts", mode + ".png")
    setTimeout(async () => {
      try {
        sendPids()
        try {
          const metrics = await Promise.race([
            host.executeJavaScript("document.querySelector('.demo-stats')?.textContent || 'NOT_READY'"),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Host renderer delayed > 3000ms")), 3000)),
          ])
          console.log("HOST_METRICS " + metrics.replace(/\s+/g, " ").trim())
        } catch (error) { console.log("HOST_METRICS_UNAVAILABLE " + error.message) }
        const png = await windowRef.capturePage()
        fs.writeFileSync(out, png.toPNG())
        console.log("SCREENSHOT " + out + " " + png.getSize().width + "x" + png.getSize().height)
        for (const [id, view] of views) {
          console.log("BOUNDS " + id + " " + JSON.stringify(view.getBounds()) + " visible=" + view.getVisible())
          const activity = await view.webContents.executeJavaScript("document.querySelector('.mock-load')?.textContent ?? 'NOT_READY'")
          console.log("ACTIVITY " + id + " " + activity)
          if (id === "codex" || id === "claude") {
            if (!smokeVisible) {
              console.log("VIEW_SCREENSHOT_SKIP " + id + " (hidden smoke window)")
            } else {
              try {
                const img = await view.webContents.capturePage()
                const file = path.join(__dirname, "artifacts", "view-" + id + ".png")
                fs.writeFileSync(file, img.toPNG())
                console.log("VIEW_SCREENSHOT " + file + " " + img.getSize().width + "x" + img.getSize().height)
              } catch (error) {
                // Electron may refuse webContents.capturePage for native child
                // views even when their OS renderer, DOM and bounds are valid.
                console.log("VIEW_SCREENSHOT_UNAVAILABLE " + id + " " + error.message)
              }
            }
          }
        }
      } catch (error) {
        console.error("SMOKE_ERROR " + error.stack)
        process.exitCode = 1
      } finally {
        app.quit()
      }
    }, 6500)
  }
})
app.on("window-all-closed", () => app.quit())
