/* Browser smoke for the isolated SDK work-duration study.
 * Run after: node plugins/chat-workspace/scripts/build.mjs
 * Uses the installed real Electron/Chromium renderer, without launching
 * any native Session, TerminalRun, model call or database connection. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { mkdirSync, writeFileSync } = require("node:fs")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")
const electronPackage = require.resolve("electron", { paths: [resolve(root, "host/desktop")] })

if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require(electronPackage),
    [__filename], { cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 40000 })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.disableHardwareAcceleration()

async function until(target, label, timeoutMs = 17000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await target()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  throw Error("Work-duration demo did not reach " + label)
}

async function run() {
  await app.whenReady()
  const window = new BrowserWindow({
    width: 1510, height: 920, show: false,
    backgroundColor: "#171717",
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, backgroundThrottling: false },
  })
  try {
    const errors = []
    window.webContents.on("console-message", event => {
      if (event.level === "error") errors.push(event.message)
    })
    window.setPosition(-1700, -1700)
    window.show()
    await window.loadFile(resolve(root, "plugins/chat-workspace/dist/index.html"),
      { query: { demo: "work-duration" } })
    const js = source => window.webContents.executeJavaScript(source)
    try {
      await until(async () => await js(
        "document.querySelector('.work-session-duration__caption')?.textContent?.includes('Đang làm việc trong khoảng')"),
      "initial running assistant row", 5000)
    } catch (cause) {
      console.log("DEMO_RUNNING_AUDIT", await js(`({
        transcript: [...document.querySelectorAll('.transcript-row')].map(el => ({
          id:el.dataset.rowId, text:el.textContent?.slice(0,130)
        })),
        markers: document.querySelectorAll('.work-session-duration-portal').length,
        markerText: document.querySelector('.work-session-duration__caption')?.textContent,
        visible: document.querySelector('.chat-transcript')?.innerText?.slice(-1200),
        root: document.getElementById('root')?.innerHTML?.length,
      })`), errors)
      throw cause
    }
    const running = await js(`({
      label: document.querySelector('.work-session-duration__caption')?.textContent,
      rows: [...document.querySelectorAll('.transcript-row')].map(row => row.className),
      insideScroll: Boolean(document.querySelector('.transcript-inner > .work-session-duration-portal')),
      activity: document.querySelector('.activity-row .activity-row__text')?.textContent,
      sdk: Boolean(document.querySelector('.hh-chat-container .chat-transcript')),
      left: document.querySelector('.transcript-row--reply .message.assistant')?.getBoundingClientRect().left,
      lineLeft: document.querySelector('.work-session-duration__line')?.getBoundingClientRect().left,
      iconLeft: document.querySelector('.work-session-duration__icon')?.getBoundingClientRect().left,
      iconRight: document.querySelector('.work-session-duration__icon')?.getBoundingClientRect().right,
      captionLeft: document.querySelector('.work-session-duration__caption > span')?.getBoundingClientRect().left,
      font: (() => {
        const reply = document.querySelector('.transcript-row--reply [data-markdown-renderer="streamdown"]')
        const caption = document.querySelector('.work-session-duration__caption')
        const a = getComputedStyle(reply), b = getComputedStyle(caption)
        return { size: [a.fontSize, b.fontSize], family: [a.fontFamily, b.fontFamily],
          weight: [a.fontWeight, b.fontWeight], lineHeight: [a.lineHeight, b.lineHeight] }
      })(),
      iconLoaded: (() => {
        const img = document.querySelector('.work-session-duration__icon')
        return img?.complete && img?.naturalWidth === 24
      })(),
    })`)
    assert.equal(running.insideScroll, true)
    assert.equal(running.sdk, true)
    assert.equal(running.activity ?? "", "")
    assert.ok(running.rows.some(row => row.includes("transcript-row--reply")))
    assert.ok(Math.abs(running.left - running.lineLeft) < 1,
      "Thin divider must begin at the same left edge as assistant reply content")
    assert.ok(Math.abs(running.left - running.iconLeft) < 1,
      "BouncingBall icon must begin at the same left edge as assistant content")
    assert.ok(running.captionLeft > running.iconRight,
      "Duration TEXT must follow the icon, with the icon owning the left margin")
    assert.equal(running.font.size[0], running.font.size[1],
      "Duration must use the same font size as ChatContainer reply text")
    assert.equal(running.font.family[0], running.font.family[1],
      "Duration must use the same font family as ChatContainer reply text")
    assert.equal(running.font.weight[0], running.font.weight[1],
      "Duration must use the same font weight as ChatContainer reply text")
    assert.equal(running.font.lineHeight[0], running.font.lineHeight[1],
      "Duration must use the same line-height as ChatContainer reply text")
    assert.equal(running.iconLoaded, true, "Supplied external SVG must load in Chromium")
    // Verify animated SVG doesn't freeze after its first SMIL step. The
    // external <img> gives its begin/end references their OWN SVG document,
    // independent of React useId() or other animated SVGs in the transcript.
    const iconFrames = await js(`(async () => {
      const img = document.querySelector('.work-session-duration__icon')
      const canvas = document.createElement('canvas')
      canvas.width = 24; canvas.height = 24
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      const samples = []
      for (let i = 0; i < 19; i++) {
        await new Promise(resolve => setTimeout(resolve, 180))
        ctx.clearRect(0, 0, 24, 24)
        ctx.drawImage(img, 0, 0, 24, 24)
        const bytes = ctx.getImageData(0, 0, 24, 24).data
        let hash = 0
        for (const byte of bytes) hash = (hash * 31 + byte) | 0
        samples.push(hash)
      }
      return samples
    })()`)
    assert.ok(new Set(iconFrames.slice(0, 8)).size > 1,
      "BouncingBall animation must advance through its initial SMIL steps")
    assert.ok(new Set(iconFrames.slice(10)).size > 1,
      "BouncingBall animation must continue cycling after its first loop")
    const target = resolve(root, "plugins/chat-workspace/.test-artifacts")
    mkdirSync(target, { recursive: true })
    writeFileSync(resolve(target, "work-session-running.png"),
      (await window.webContents.capturePage()).toPNG())

    await until(async () => await js(`Boolean(document.querySelector('.retry-tool'))
      && [...document.querySelectorAll('.transcript-row--tool')].length >= 3`),
    "read, Retry and TerminalRun SDK rows")
    await until(async () => await js(
      "document.querySelector('.work-session-duration__caption')?.getAttribute('data-duration-mode') === 'exact'"),
    "native-finished precise label")
    const finished = await js(`({
      label: document.querySelector('.work-session-duration__caption')?.textContent,
      actualTools: [...document.querySelectorAll('.transcript-row--tool')].length,
      read: document.querySelector('.transcript-row[data-row-id^="work-read-"]') !== null,
      terminal: document.querySelector('.transcript-row[data-row-id^="work-terminal-"]') !== null,
      retry: document.querySelector('.retry-tool') !== null,
      reply: document.querySelectorAll('.transcript-row--reply').length,
      marker: document.querySelectorAll('.work-session-duration').length,
      activity: document.querySelector('.activity-row .activity-row__text')?.textContent,
    })`)
    assert.match(finished.label, /^Đã làm việc trong \d+s$/)
    assert.equal(finished.read, true)
    assert.equal(finished.terminal, true)
    assert.equal(finished.retry, true)
    assert.equal(finished.marker, 1)
    assert.ok(finished.reply >= 2)
    assert.equal(finished.activity ?? "", "")
    writeFileSync(resolve(target, "work-session-finished.png"),
      (await window.webContents.capturePage()).toPNG())
    await js(`[...document.querySelectorAll('.work-session-controls button')]
      .find(button => button.textContent.includes('VI'))?.click()`)
    const english = await js(
      "document.querySelector('.work-session-duration__caption')?.textContent")
    assert.match(english, /^Worked for \d+s$/)
    if (errors.length) console.log("Renderer warnings:", errors.slice(0, 5))
    console.log("Work-duration real Chromium SDK demo PASS:", finished, english)
  } finally {
    if (!window.isDestroyed()) window.destroy()
    app.quit()
  }
}

run().then(() => process.exit(0)).catch(error => {
  console.error(error)
  process.exit(1)
})
