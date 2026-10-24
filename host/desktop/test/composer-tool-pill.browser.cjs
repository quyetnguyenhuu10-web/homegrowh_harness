/* Browser regression for independently opening and softly retracting tool popups. */
const assert = require("node:assert/strict")
const path = require("node:path")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."),
    env, windowsHide: true, stdio: "inherit", timeout: 30000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1150, height: 850, show: true,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(path.resolve(__dirname, "../../../plugins/chat-workspace/dist/production-web/index.html"),
      { query: { preview: "sandbox" } })
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      for (let i = 0; i < 80 && document.querySelectorAll(".composer-tool-pill__item").length !== 2; i++)
        await sleep(100)
      const todo = document.querySelector('[data-panel="todo"]')
      const permission = document.querySelector('[data-panel="approval"]')
      if (!todo || !permission) throw Error("Both notification pill halves were not rendered")
      const bar = document.querySelector(".composer-session-bar")
      const headline = bar?.querySelector(".composer-session-bar__headline")
      const prompt = bar?.querySelector(".composer-session-bar__prompt")
      const barBackground = bar ? getComputedStyle(bar).backgroundColor : null
      const todoBackground = getComputedStyle(todo).backgroundColor
      const approvalBackground = getComputedStyle(permission).backgroundColor
      const noticePosition = button => {
        const dot = button.querySelector(".composer-tool-pill__notice")
        if (!dot) return false
        const buttonRect = button.getBoundingClientRect()
        const dotRect = dot.getBoundingClientRect()
        const labelRect = button.querySelector('.composer-tool-pill__label').getBoundingClientRect()
        return dotRect.top >= buttonRect.top && dotRect.top <= buttonRect.top + 9
          && dotRect.left >= labelRect.right && dotRect.left - labelRect.right <= 12
      }
      const aligned = [headline, prompt, todo, permission].every(item => {
        if (!item || !bar) return false
        const rect = item.getBoundingClientRect()
        const parent = bar.getBoundingClientRect()
        return rect.top >= parent.top && rect.bottom <= parent.bottom
          && Math.abs(rect.top + rect.height / 2 - (parent.top + parent.height / 2 + 4)) < 12
      })
      const badges = noticePosition(todo) && noticePosition(permission)
      const noGlobalStatus = !bar?.querySelector(".composer-session-bar__activity")
        && !bar?.textContent.includes("Đang hoạt động")
      todo.click()
      await sleep(280)
      const todoPopup = document.querySelector('#' + todo.getAttribute('aria-controls'))
      const todoOpened = !!todoPopup && todoPopup.dataset.open === 'true'
        && todoPopup.getBoundingClientRect().height > 40
      permission.click()
      await sleep(280)
      const permissionPopup = document.querySelector('#' + permission.getAttribute('aria-controls'))
      const bothOpened = todo.getAttribute("aria-expanded") === "true"
        && permission.getAttribute("aria-expanded") === "true"
        && !!permissionPopup?.querySelector('.workspace-access-prompt__allow')
        && !!permissionPopup?.querySelector('.workspace-access-prompt__deny')
      todo.click()
      await sleep(20)
      const stillMounted = todoPopup.isConnected && todoPopup.dataset.open === 'false'
      await sleep(70)
      const midwayOpacity = Number.parseFloat(getComputedStyle(todoPopup).opacity)
      const midwayHeight = todoPopup.getBoundingClientRect().height
      const permissionStillOpen = permissionPopup.dataset.open === 'true'
      await sleep(190)
      const after = getComputedStyle(todoPopup)
      const hiddenAfterExit = todoPopup.isConnected && todoPopup.getBoundingClientRect().height < 2
        && after.visibility === 'hidden' && after.opacity === '0'
      todo.click()
      await sleep(280)
      const reopened = todoPopup.isConnected && todoPopup.dataset.open === 'true'
        && todoPopup.getBoundingClientRect().height > 40
      permission.click()
      await sleep(280)
      const approvalClosedIndependently = permissionPopup.dataset.open === 'false'
        && todoPopup.dataset.open === 'true'
      return { todoOpened, bothOpened, stillMounted, midwayOpacity, midwayHeight,
        permissionStillOpen, hiddenAfterExit, reopened, approvalClosedIndependently,
        aligned, badges, noGlobalStatus, barBackground, todoBackground, approvalBackground,
        todoBounds: todoPopup?.getBoundingClientRect().toJSON(),
        todoStyle: todoPopup ? {
          display: getComputedStyle(todoPopup).display,
          gridTemplateRows: getComputedStyle(todoPopup).gridTemplateRows,
          visibility: getComputedStyle(todoPopup).visibility,
          opacity: getComputedStyle(todoPopup).opacity,
        } : null,
        todoMounted: todoPopup?.isConnected, todoDataOpen: todoPopup?.dataset.open,
        todoHtml: todoPopup?.outerHTML?.slice(0, 550), url: location.href }
    })()`)
    assert.equal(result.todoOpened, true, JSON.stringify(result))
    assert.equal(result.bothOpened, true)
    assert.equal(result.aligned, true, "Session label, prompt and both buttons must share one row")
    assert.equal(result.badges, true, "Green dots must sit near the top-right of each label")
    assert.equal(result.noGlobalStatus, true, "No separate activity indicator may remain")
    assert.equal(result.barBackground, "rgb(48, 48, 48)", "Actual rendered bar color must be #303030")
    assert.equal(result.todoBackground, "rgba(0, 0, 0, 0)", "Todo inherits the bar background")
    assert.equal(result.approvalBackground, "rgba(0, 0, 0, 0)", "Approval inherits the bar background")
    assert.equal(result.stillMounted, true, "Closing must not immediately unmount the popup: " + JSON.stringify(result))
    assert(result.midwayOpacity > 0 && result.midwayOpacity < 1,
      "Opacity must animate toward hidden, not jump instantly: " + JSON.stringify(result))
    assert(result.midwayHeight > 0, "Height must still be animating during exit")
    assert.equal(result.permissionStillOpen, true)
    assert.equal(result.hiddenAfterExit, true)
    assert.equal(result.reopened, true)
    assert.equal(result.approvalClosedIndependently, true)
    console.log("PASS composer pill opens and retracts both independent popups smoothly")
  } finally { win.destroy() }
}
run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
