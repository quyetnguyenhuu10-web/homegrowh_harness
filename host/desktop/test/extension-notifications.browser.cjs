const assert = require("node:assert/strict")
const { readFileSync, mkdtempSync, writeFileSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join, resolve } = require("node:path")
const { buildSync } = require("esbuild")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30000,
  })
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  const js = buildSync({
    entryPoints: [resolve(__dirname, "../../renderer/src/extension_notifications.owner.ts")],
    bundle: true, platform: "browser", format: "iife", globalName: "HostExtensionNotices",
    write: false, logLevel: "silent",
  }).outputFiles[0].text
  const css = readFileSync(resolve(__dirname, "../../renderer/src/extension_notifications.css"), "utf8")
  const temporary = mkdtempSync(join(tmpdir(), "hh-host-extension-banner-"))
  const html = join(temporary, "index.html")
  writeFileSync(html, `<html><head><style>${css}</style></head><body style="background:#101010;color:white">
    <div id="hh-host-panel"><div id="host-content" style="position:relative;width:430px;height:750px"></div></div>
  </body></html>`)
  const win = new BrowserWindow({ show: false, width: 520, height: 850,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(html)
    await win.webContents.executeJavaScript(js)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const timers = []
      const originalTimer = window.setTimeout
      window.setTimeout = (fn, ms, ...args) => {
        if (ms === 10000) timers.push(fn)
        return originalTimer(fn, ms, ...args)
      }
      try {
        const state = HostExtensionNotices.createExtensionNotifications(
          document.getElementById("host-content"), async raw => { window.copiedRaw = raw })
        const make = n => ({ source: "desktop", operation: "models_register", type: "protocol_error",
          message: "Error " + n, data: [{ id: n }], causes: [] })
        const first = { ...make("wrapper"), causes: [make("original cause")] }
        state.show(first)
        state.show(structuredClone(first))
        const deduped = document.querySelectorAll(".extension-notification").length === 1 && timers.length === 1
        for (let i = 1; i <= 5; ++i) state.show(make(i))
        const cards = [...document.querySelectorAll(".extension-notification")]
        const bounded = cards.length === 5 && !cards.some(c => c.textContent.includes("original cause"))
        const card = cards.at(-1)
        const summary = card.querySelector(".extension-notification__summary")
        const controls = card.querySelectorAll("button")
        const palette = getComputedStyle(card).backgroundColor
        const textSize = getComputedStyle(card).fontSize
        const concealed = card.querySelector("pre").hidden
        controls[0].click()
        const revealed = !card.querySelector("pre").hidden && card.querySelector("pre").textContent.includes('"source": "desktop"')
        controls[1].click()
        await new Promise(resolve => originalTimer(resolve, 30))
        const copied = window.copiedRaw === card.querySelector("pre").textContent
          && controls[1].getAttribute("aria-label") === "Đã sao chép lỗi"
        const last = timers.at(-1)
        last()
        const expired = !card.isConnected && document.querySelectorAll(".extension-notification").length === 4
        const remaining = document.querySelector(".extension-notification")
        remaining.querySelectorAll("button")[2].click()
        const closed = !remaining.isConnected && document.querySelectorAll(".extension-notification").length === 3
        state.dispose()
        const disposed = document.querySelector(".extension-notification-stack") === null
        return { deduped, bounded, palette, textSize, concealed, revealed, copied, expired, closed,
          disposed, label: summary.textContent, controlCount: controls.length }
      } finally { window.setTimeout = originalTimer }
    })()`)
    assert.equal(result.deduped, true, JSON.stringify(result))
    assert.equal(result.bounded, true)
    assert.equal(result.palette, "rgb(214, 91, 99)")
    assert.equal(result.textSize, "14px")
    assert.equal(result.concealed, true)
    assert.equal(result.revealed, true)
    assert.equal(result.copied, true)
    assert.equal(result.expired, true)
    assert.equal(result.closed, true)
    assert.equal(result.disposed, true)
    assert.equal(result.controlCount, 3)
    console.log("HOST_EXTENSION_BANNER_PASS: Git View palette, stack/dedupe, JSON disclosure, copy, close, 10s expiry")
  } finally { win.destroy(); rmSync(temporary, { recursive: true, force: true }) }
}
app.whenReady().then(run).then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
