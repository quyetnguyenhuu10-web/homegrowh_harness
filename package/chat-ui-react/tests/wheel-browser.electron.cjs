/* Optional real Chromium wheel regression; run with Node 24, no Bun:
 * node package/chat-ui-react/tests/wheel-browser.electron.cjs
 */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { createRequire } = require("node:module")
const { resolve, join } = require("node:path")
const { mkdtempSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")

const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const hostRequire = createRequire(resolve(root, "host/desktop/package.json"))
  const profile = mkdtempSync(join(tmpdir(), "hh-wheel-browser-"))
  const env = { ...process.env, HH_WHEEL_BROWSER_PROFILE: profile }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const launched = spawnSync(hostRequire("electron"), [__filename], {
      cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30_000,
    })
    if (launched.error) console.error(launched.error)
    process.exitCode = launched.status ?? 1
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
} else {
  const { app, BrowserWindow } = require("electron")
  app.disableHardwareAcceleration()
  app.setPath("userData", process.env.HH_WHEEL_BROWSER_PROFILE)
  async function run() {
    await app.whenReady()
    const win = new BrowserWindow({
      show: false, width: 1200, height: 850,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, offscreen: true },
    })
    win.webContents.setFrameRate(60)
    try {
      await win.loadFile(resolve(root, "plugins/chat-workspace/dist/index.html"),
        { query: { demo: "scroll-stress" } })
      let point
      for (let attempt = 0; attempt < 100; attempt++) {
        point = await win.webContents.executeJavaScript(`(() => {
          const node = document.querySelector(".chat-transcript")
          if (!node || node.scrollHeight - node.clientHeight < 400) return null
          const r = node.getBoundingClientRect()
          return { x: Math.round(r.left + 20),
            y: Math.round((r.top + r.bottom) / 2) }
        })()`)
        if (point) break
        await new Promise(done => setTimeout(done, 25))
      }
      assert.ok(point, "Chat transcript should have scrollable content")
      // The demo initially follows the live tail. A real upward wheel gesture
      // releases that pin before positioning the reader in the page interior.
      await win.webContents.executeJavaScript(`document.querySelector(".chat-transcript")
        .dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }))`)
      await new Promise(done => setTimeout(done, 220))
      await win.webContents.executeJavaScript(`(() => {
        const node = document.querySelector(".chat-transcript")
        node.scrollTop = (node.scrollHeight - node.clientHeight) / 2
        window.wheelSamples = [node.scrollTop]
        let count = 0
        const record = () => {
          window.wheelSamples.push(node.scrollTop)
          if (++count < 30) requestAnimationFrame(record)
        }
        requestAnimationFrame(record)
      })()`)
      await new Promise(done => setTimeout(done, 40))
      win.webContents.debugger.attach("1.3")
      await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseWheel", ...point, deltaX: 0, deltaY: 120,
      })
      await new Promise(done => setTimeout(done, 550))
      const samples = await win.webContents.executeJavaScript("window.wheelSamples")
      const first = samples[0]
      const moved = samples.filter(value => value > first + 1 && value < first + 119)
      const last = samples.at(-1)
      assert.ok(moved.length >= 2,
        "Coarse wheel must pass through multiple intermediate CSS-pixel positions")
      assert.ok(last > first + 115 && last < first + 125,
        "Wheel must travel the requested distance, without overscroll or rollback")
      console.log("PASS: Chromium wheel movement is continuous", {
        intermediateFrames: moved.length, distance: +(last - first).toFixed(2),
      })
    } finally {
      if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach()
      win.destroy()
      app.quit()
    }
  }
  run().catch(error => { console.error(error); app.exit(1) })
}
