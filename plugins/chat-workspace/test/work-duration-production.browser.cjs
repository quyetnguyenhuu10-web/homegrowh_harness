/* Real Chromium smoke of the actual production ChatContainer duration row.
 * The fixture runs only simulation; no native Session/model/tool process. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")
const electron = require.resolve("electron", { paths: [resolve(root, "host/desktop")] })

if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require(electron), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.disableHardwareAcceleration()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn, label, ms = 17000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await wait(60)
  }
  throw Error("Production duration test timed out: " + label)
}
async function run() {
  await app.whenReady()
  const window = new BrowserWindow({ show: false, width: 1500, height: 900,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, backgroundThrottling: false,
    },
  })
  try {
    const errors = []
    window.webContents.on("console-message", event => {
      if (event.level === "error") errors.push(event.message)
    })
    window.setPosition(-1800, -1800)
    window.show()
    await window.loadFile(resolve(root, "plugins/chat-workspace/dist/index.html"),
      { query: { demo: "work-duration-sdk" } })
    const js = code => window.webContents.executeJavaScript(code)
    // Must be visible from the user Send, before the first assistant row.
    await until(() => js(`!!document.querySelector('.chat-work-duration[data-duration-mode="approximate"]')
      && document.querySelectorAll('.transcript-row--reply').length === 0`),
    "user-send approximate clock before first AI row", 7000)
    const initial = await js(`({
      user: document.querySelector('.transcript-row--user')?.dataset.rowId,
      label: document.querySelector('.chat-work-duration__caption span')?.textContent,
      firstAssistant: document.querySelector('.transcript-row--reply') !== null,
      iconLeft: document.querySelector('.chat-work-duration__icon')?.getBoundingClientRect().left,
      lineLeft: document.querySelector('.chat-work-duration__line')?.getBoundingClientRect().left,
      iconSrc: document.querySelector('.chat-work-duration__icon')?.src,
      font: (() => {
        const node = document.querySelector('.chat-work-duration__caption')
        const style = getComputedStyle(node)
        return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight]
      })(),
    })`)
    assert.ok(initial.user)
    assert.equal(initial.firstAssistant, false)
    assert.match(initial.label, /^Đang làm việc trong khoảng \d+s$/)
    assert.ok(Math.abs(initial.iconLeft - initial.lineLeft) < 1)
    assert.match(initial.iconSrc, /^data:image\/svg\+xml/)
    assert.ok(initial.font[1] && parseFloat(initial.font[1]) >= 13)

    // Compare pixels over several SMIL cycles. This specifically prevents
    // React SVG begin/end IDs freezing the BouncingBall after one transition.
    const frames = await js(`(async () => {
      const img = document.querySelector('.chat-work-duration__icon')
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 24
      const ctx = canvas.getContext('2d', {willReadFrequently:true})
      const values = []
      for (let n = 0; n < 21; n++) {
        await new Promise(done => setTimeout(done, 110))
        ctx.clearRect(0,0,24,24)
        ctx.drawImage(img,0,0,24,24)
        const data = ctx.getImageData(0,0,24,24).data
        let hash = 0
        for (const value of data) hash = (Math.imul(hash,31) + value) | 0
        values.push(hash)
      }
      return values
    })()`)
    assert.ok(new Set(frames.slice(0, 9)).size > 1, "BouncingBall must move initially")
    assert.ok(new Set(frames.slice(12)).size > 1, "BouncingBall must keep looping")

    await until(() => js(
      `document.querySelector('.chat-work-duration[data-duration-mode="exact"]') !== null`),
    "native exact completion")
    const ended = await js(`({
      markers: document.querySelectorAll('.chat-work-duration').length,
      exact: document.querySelector('.chat-work-duration[data-duration-mode="exact"]')?.textContent,
      approximate: document.querySelector('.chat-work-duration[data-duration-mode="approximate"]') !== null,
      retry: document.querySelector('.retry-tool') !== null,
      tools: document.querySelectorAll('.transcript-row--tool').length,
      replies: document.querySelectorAll('.transcript-row--reply').length,
      activity: document.querySelector('.activity-row .activity-row__text')?.textContent,
    })`)
    assert.equal(ended.markers, 1)
    assert.match(ended.exact, /^Đã làm việc trong \d+s$/)
    assert.equal(ended.approximate, false)
    assert.equal(ended.retry, true)
    assert.ok(ended.tools >= 3)
    assert.ok(ended.replies >= 2)
    assert.equal(ended.activity ?? "", "")
    if (errors.length) throw Error("Renderer errors: " + errors.join("; "))
    console.log("Production SDK duration Chromium PASS:", initial.label, "→", ended.exact)
  } finally {
    if (!window.isDestroyed()) window.destroy()
    app.quit()
  }
}
run().then(() => process.exit(0)).catch(cause => {
  console.error(cause)
  process.exit(1)
})
