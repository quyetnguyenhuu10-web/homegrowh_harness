/* Actual Chromium regression for the md_ai-style composer label fade and hover reveal. */
const assert = require("node:assert/strict")
const path = require("node:path")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."), env, windowsHide: true,
    stdio: "inherit", timeout: 30000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1200, height: 820, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadURL("http://127.0.0.1:3094/?preview=sandbox")
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      for (let i = 0; i < 80 &&
        document.querySelectorAll('.composer-tool-pill__item').length !== 4; i++) await sleep(100)
      const extension = document.querySelector('[data-panel="extension"] .composer-tool-pill__label')
      const todo = document.querySelector('[data-panel="todo"] .composer-tool-pill__label')
      const approval = document.querySelector('[data-panel="approval"] .composer-tool-pill__label')
      if (!extension || !todo || !approval) throw Error("Expected all three tool labels")
      const labels = [extension, todo, approval]
      labels.forEach(el => { el.style.width = '74px'; el.style.flex = '0 0 74px' })
      const shiftIsMeasured = el => {
        const content = el.querySelector('.composer-reveal-text__content')
        const expected = Math.max(0, content.scrollWidth - el.clientWidth)
        const measured = -parseFloat(el.style.getPropertyValue('--composer-reveal-shift'))
        return el.classList.contains('is-overflowing') && Math.abs(expected - measured) <= 1
      }
      for (let i = 0; i < 30 && labels.some(el => !shiftIsMeasured(el)); i++)
        await sleep(50)
      const clipped = labels.map(el => ({
        label: el.textContent,
        width: el.clientWidth,
        contentWidth: el.querySelector('.composer-reveal-text__content').scrollWidth,
        mask: getComputedStyle(el).maskImage,
        overflowing: el.classList.contains('is-overflowing'),
        shift: el.style.getPropertyValue('--composer-reveal-shift'),
        duration: el.style.getPropertyValue('--composer-reveal-duration'),
      }))
      approval.style.width = '350px'
      approval.style.flex = '0 0 350px'
      for (let i = 0; i < 30 && approval.classList.contains('is-overflowing'); i++) await sleep(50)
      return { clipped, expanded: [...document.querySelectorAll('.composer-tool-pill__item')]
        .map(el => el.getAttribute('aria-expanded')),
        fullWidth: { isOverflowing: approval.classList.contains('is-overflowing'),
          mask: getComputedStyle(approval).maskImage } }
    })()`)
    console.log("COMPOSER_REVEAL", JSON.stringify(result, null, 2))
    assert.equal(result.clipped.length, 3)
    for (const label of result.clipped) {
      assert.equal(label.overflowing, true, label.label)
      assert(label.contentWidth > label.width, label.label)
      assert.match(label.mask, /linear-gradient/)
      assert.match(label.shift, /^-\d+(?:\.\d+)?px$/)
      assert.match(label.duration, /^\d+(?:\.\d+)?ms$/)
      assert(Math.abs(parseFloat(label.shift) + (label.contentWidth - label.width)) <= 1,
        "Reveal must travel the complete clipped width: " + label.label)
    }
    assert.deepEqual(result.expanded, ["false", "false", "false", "false"])
    assert.equal(result.fullWidth.isOverflowing, false)
    assert.equal(result.fullWidth.mask, "none")
    // A hidden BrowserWindow cannot receive real pointer hover. Force :hover
    // using Chromium's CSS inspector protocol and inspect computed animation.
    const debuggerApi = win.webContents.debugger
    debuggerApi.attach("1.3")
    await debuggerApi.sendCommand("DOM.enable")
    await debuggerApi.sendCommand("CSS.enable")
    const { root } = await debuggerApi.sendCommand("DOM.getDocument")
    const { nodeId } = await debuggerApi.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId, selector: '[data-panel="extension"] .composer-tool-pill__label',
    })
    assert(nodeId)
    await debuggerApi.sendCommand("CSS.forcePseudoState", {
      nodeId, forcedPseudoClasses: ["hover"],
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    const hover = await win.webContents.executeJavaScript(`(() => {
      const label = document.querySelector('[data-panel="extension"] .composer-tool-pill__label')
      return { hovered: label.matches(':hover'),
        mask: getComputedStyle(label).maskImage,
        animation: getComputedStyle(label.querySelector('.composer-reveal-text__content')).animationName }
    })()`)
    console.log("COMPOSER_REVEAL_HOVER", JSON.stringify(hover))
    assert.equal(hover.mask, "none")
    assert.equal(hover.animation, "composer-project-title-reveal")
    await debuggerApi.sendCommand("CSS.forcePseudoState", {
      nodeId, forcedPseudoClasses: [],
    })
    const { nodeId: todoNode } = await debuggerApi.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId, selector: '[data-panel="todo"]',
    })
    assert(todoNode)
    await debuggerApi.sendCommand("CSS.forcePseudoState", {
      nodeId: todoNode, forcedPseudoClasses: ["hover"],
    })
    const todoHover = await win.webContents.executeJavaScript(`(() => {
      const label = document.querySelector('[data-panel="todo"] .composer-reveal-text')
      return { mask: getComputedStyle(label).maskImage,
        animation: getComputedStyle(label.querySelector('.composer-reveal-text__content')).animationName,
        expanded: label.closest('button').getAttribute('aria-expanded') }
    })()`)
    console.log("COMPOSER_TODO_REVEAL_HOVER", JSON.stringify(todoHover))
    assert.equal(todoHover.mask, "none")
    assert.equal(todoHover.animation, "composer-project-title-reveal")
    assert.equal(todoHover.expanded, "false")
    debuggerApi.detach()
    const soloPills = await win.webContents.executeJavaScript(`(() => {
      const pill = document.querySelector('.composer-tool-pill')
      const todo = pill.querySelector('[data-panel="todo"]')
      const approval = pill.querySelector('[data-panel="approval"]')
      const both = pill.getBoundingClientRect().width
      approval.remove()
      const todoOnly = pill.getBoundingClientRect().width
      todo.remove()
      pill.append(approval)
      const approvalOnly = pill.getBoundingClientRect().width
      return { both, todoOnly, approvalOnly }
    })()`)
    console.log("COMPOSER_SOLO_PILL_WIDTH", JSON.stringify(soloPills))
    assert(soloPills.todoOnly >= 210, "Todo pill should stay readable when alone")
    assert(soloPills.approvalOnly >= 210, "Approval pill should stay readable when alone")
  } finally {
    win.destroy()
    app.quit()
  }
}
run().catch(err => { console.error(err); app.exit(1) })
