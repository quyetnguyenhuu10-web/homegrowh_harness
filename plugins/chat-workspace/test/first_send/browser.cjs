const { app, BrowserWindow } = require("electron")
const { resolve } = require("node:path")
const audit = process.env.HH_UI_SCROLL_AUDIT
if (!audit) throw Error("Missing isolated first-Send fixture directory")
app.setPath("userData", resolve(audit, "profile"))
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 850,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  try {
    await win.loadFile(resolve(audit, "index.html"))
    let result
    for (let attempt = 0; attempt < 120; attempt++) {
      const raw = await win.webContents.executeJavaScript("document.documentElement.dataset.firstSendResult")
      if (raw) { result = JSON.parse(raw); break }
      await new Promise(done => setTimeout(done, 50))
    }
    if (!result?.pass) throw Error("Initial Send status hidden before model response: " + JSON.stringify(result))
    console.log(JSON.stringify(result))
    win.destroy()
    app.exit(0)
  } catch (error) {
    console.error(error)
    win.destroy()
    app.exit(1)
  }
}).catch(error => { console.error(error); app.exit(1) })
