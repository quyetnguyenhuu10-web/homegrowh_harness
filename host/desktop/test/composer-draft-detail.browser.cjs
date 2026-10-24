/* Chromium regression: queued messages share the pill reveal geometry and
 * open an independent, viewport-centered, internally scrollable detail dialog. */
const assert = require("node:assert/strict")
const path = require("node:path")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."),
    env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1200, height: 850, show: true,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(path.resolve(__dirname, "../../../plugins/chat-workspace/dist/production-web/index.html"),
      { query: { preview: "sandbox" } })
    const before = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      for (let i = 0; i < 80 && !document.querySelector('[data-panel="queued-messages"]'); i++)
        await sleep(100)
      document.querySelector('[data-panel="queued-messages"]')?.click()
      for (let i = 0; i < 60 && document.querySelectorAll('.composer-draft-queue__item').length !== 12; i++)
        await sleep(80)
      await sleep(320)
      const rows = [...document.querySelectorAll('.composer-draft-queue__item')]
      const detailButtons = [...document.querySelectorAll('.composer-draft-queue__detail')]
      const firstText = rows[0]?.querySelector('.composer-draft-queue__text')
      const shortText = rows[1]?.querySelector('.composer-draft-queue__text')
      return {
        rows: rows.length, details: detailButtons.length,
        firstClipped: firstText?.classList.contains('is-overflowing'),
        firstMask: firstText ? getComputedStyle(firstText).maskImage : null,
        firstWhiteSpace: firstText ? getComputedStyle(firstText).whiteSpace : null,
        firstBackground: rows[0] ? getComputedStyle(rows[0]).backgroundColor : null,
        firstContentWidth: firstText?.firstElementChild?.scrollWidth,
        firstViewportWidth: firstText?.clientWidth,
        shortHasDetail: !!rows[1]?.querySelector('.composer-draft-queue__detail'),
        multilineHasDetail: !!rows[3]?.querySelector('.composer-draft-queue__detail'),
      }
    })()`)
    assert.equal(before.rows, 12, JSON.stringify(before))
    assert(before.details >= 2, "Overflow and newline previews must expose details: " + JSON.stringify(before))
    assert.equal(before.firstClipped, true, JSON.stringify(before))
    assert.match(before.firstMask, /linear-gradient/)
    assert.equal(before.firstWhiteSpace, "nowrap")
    assert.equal(before.firstBackground, "rgba(0, 0, 0, 0)")
    assert(before.firstContentWidth > before.firstViewportWidth)
    assert.equal(before.shortHasDetail, false, JSON.stringify(before))
    assert.equal(before.multilineHasDetail, true)

    const debuggerApi = win.webContents.debugger
    debuggerApi.attach("1.3")
    await debuggerApi.sendCommand("DOM.enable")
    await debuggerApi.sendCommand("CSS.enable")
    const { root } = await debuggerApi.sendCommand("DOM.getDocument")
    const { nodeId } = await debuggerApi.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId, selector: '.composer-draft-queue__item[data-draft-id="demo-draft-1"]',
    })
    assert(nodeId, "Cannot target first draft for hover")
    await debuggerApi.sendCommand("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] })
    const hover = await win.webContents.executeJavaScript(`(() => {
      const text = document.querySelector('[data-draft-id="demo-draft-1"] .composer-draft-queue__text')
      return {
        mask: getComputedStyle(text).maskImage,
        animation: getComputedStyle(text.firstElementChild).animationName,
      }
    })()`)
    assert.equal(hover.mask, "none")
    assert.equal(hover.animation, "composer-project-title-reveal")
    await debuggerApi.sendCommand("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] })
    debuggerApi.detach()

    const detail = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      document.querySelector('[data-draft-id="demo-draft-1"] .composer-draft-queue__detail').click()
      for (let i = 0; i < 30 && !document.querySelector('.composer-draft-detail__dialog'); i++)
        await sleep(30)
      const dialog = document.querySelector('.composer-draft-detail__dialog')
      const text = dialog?.querySelector('.composer-draft-detail__text')
      const body = dialog?.querySelector('.composer-draft-detail__body')
      const r = dialog?.getBoundingClientRect()
      const centerX = r ? r.left + r.width / 2 : null
      const centerY = r ? r.top + r.height / 2 : null
      // Force a small viewport inside the dialog to verify internal scroll.
      body.style.maxHeight = '65px'
      return {
        open: !!dialog, modal: dialog?.getAttribute('aria-modal'),
        portalParent: dialog?.closest('.composer-draft-detail-portal')?.parentElement === document.body,
        centered: Math.abs(centerX - innerWidth / 2) < 2 && Math.abs(centerY - innerHeight / 2) < 2,
        fullText: text?.textContent,
        whiteSpace: text ? getComputedStyle(text).whiteSpace : null,
        overflowY: getComputedStyle(body).overflowY,
        canScroll: body.scrollHeight > body.clientHeight,
        maxHeight: getComputedStyle(dialog).maxHeight,
        activeClose: document.activeElement?.getAttribute('aria-label') === 'Đóng chi tiết tin nhắn',
      }
    })()`)
    assert.equal(detail.open, true)
    assert.equal(detail.modal, "true")
    assert.equal(detail.portalParent, true)
    assert.equal(detail.centered, true, JSON.stringify(detail))
    assert(detail.fullText.includes("đối chiếu dữ liệu được khôi phục"))
    assert.equal(detail.whiteSpace, "pre-wrap")
    assert.equal(detail.overflowY, "auto")
    assert.equal(detail.canScroll, true, JSON.stringify(detail))
    assert.equal(detail.activeClose, true)
    await win.webContents.executeJavaScript(`document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    const closed = await win.webContents.executeJavaScript(`({
      dialogClosed: !document.querySelector('.composer-draft-detail__dialog'),
      queueStillOpen: document.querySelector('[data-panel="queued-messages"]').getAttribute('aria-expanded') === 'true',
    })`)
    assert.equal(closed.dialogClosed, true)
    assert.equal(closed.queueStillOpen, true)
    console.log("PASS queue item fade, hover reveal and centered scrollable message detail")
  } finally { win.destroy() }
}
run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
