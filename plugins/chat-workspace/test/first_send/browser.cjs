const { app, BrowserWindow } = require("electron")
const { resolve } = require("node:path")
const audit = process.env.HH_UI_SCROLL_AUDIT
if (!audit) throw Error("Missing isolated first-Send fixture directory")
app.setPath("userData", resolve(audit, "profile"))
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 850,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, offscreen: true } })
  win.webContents.setFrameRate(60)
  win.webContents.on("console-message", details => {
    if (details.level === "error") console.error("First Send renderer:", details.message)
  })
  win.webContents.on("did-fail-load", (_event, code, description) => {
    console.error("First Send load failed:", code, description)
  })
  try {
    await win.loadFile(resolve(audit, "index.html"))
    let result
    for (let attempt = 0; attempt < 120; attempt++) {
      const raw = await win.webContents.executeJavaScript("document.documentElement.dataset.firstSendResult")
      if (raw) { result = JSON.parse(raw); break }
      await new Promise(done => setTimeout(done, 50))
    }
    if (!result?.pass) {
      const diagnostic = result ?? await win.webContents.executeJavaScript(
        '({ ready: document.readyState, body: document.body.innerText.slice(0, 450) })')
      throw Error("Initial Send follow/visibility regression: " + JSON.stringify(diagnostic))
    }
    console.log(JSON.stringify(result))
    win.destroy()
    app.exit(0)
  } catch (error) {
    console.error(error)
    win.destroy()
    app.exit(1)
  }
  return undefined
}).catch(error => { console.error(error); app.exit(1) })
