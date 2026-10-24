/* The three composer panels must not leave empty height when a visited
 * queue panel collapses. Exercises the actual production preview in Electron. */
const assert = require("node:assert/strict")
const path = require("node:path")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."), env,
    windowsHide: true, stdio: "inherit", timeout: 45000,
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
      for (let i = 0; i < 90 && document.querySelectorAll('.composer-tool-pill__item').length !== 3; i++)
        await sleep(100)
      const todo = document.querySelector('[data-panel="todo"]')
      const approval = document.querySelector('[data-panel="approval"]')
      const queue = document.querySelector('[data-panel="queued-messages"]')
      if (!todo || !approval || !queue) throw Error('Missing one of three pill segments')
      // A queue that has been opened once must not reserve its 10px content
      // padding after closing, even when other panels stay open.
      queue.click()
      await sleep(350)
      queue.click()
      todo.click()
      approval.click()
      await sleep(450)
      const queuePopup = document.querySelector('.composer-tool-tray__popup--queue')
      const todoPopup = document.querySelector('.todo-write-popup')
      const approvalPopup = document.querySelector('.workspace-access-prompt')
      const bar = document.querySelector('.composer-session-bar')
      const q = queuePopup?.getBoundingClientRect()
      const t = todoPopup?.getBoundingClientRect()
      const a = approvalPopup?.getBoundingClientRect()
      const b = bar?.getBoundingClientRect()
      const closed = {
        queueHeight: q?.height,
        queuePadding: queuePopup ? getComputedStyle(queuePopup.querySelector('.composer-tool-tray__popup-content')).padding : null,
        gapAfterTodo: t && b ? b.top - t.bottom : null,
        gapBetweenPopups: t && a ? t.top - a.bottom : null,
        queueOpen: queue.getAttribute('aria-expanded'),
        todoOpen: todo.getAttribute('aria-expanded'),
        approvalOpen: approval.getAttribute('aria-expanded'),
      }
      queue.click()
      await sleep(380)
      const composerRect = document.querySelector('.chat-composer')?.getBoundingClientRect()
      const barRect = bar?.getBoundingClientRect()
      const popupRects = [...document.querySelectorAll('.composer-tool-tray__popup')]
        .map(panel => panel.getBoundingClientRect())
      return {
        ...closed,
        allOpen: queue.getAttribute('aria-expanded') === 'true',
        sessionBarBackground: bar ? getComputedStyle(bar).backgroundColor : null,
        openedPanelBackgrounds: [approvalPopup, todoPopup, queuePopup]
          .map(panel => panel ? getComputedStyle(panel).backgroundColor : null),
        matchesSessionBar: !!barRect && popupRects.length === 3
          && popupRects.every(rect => Math.abs(rect.left - barRect.left) < 1
            && Math.abs(rect.right - barRect.right) < 1),
        distinctFromWideComposer: !!composerRect && !!barRect
          && barRect.left > composerRect.left + 10
          && composerRect.right > barRect.right + 10,
        gaps: popupRects.length === 3 && barRect ? [
          popupRects[1].top - popupRects[0].bottom,
          popupRects[2].top - popupRects[1].bottom,
          barRect.top - popupRects[2].bottom,
        ] : [],
      }
    })()`)
    assert.equal(result.queueOpen, "false")
    assert.equal(result.todoOpen, "true")
    assert.equal(result.approvalOpen, "true")
    assert.equal(result.queuePadding, "0px")
    assert(result.queueHeight < 1, "Closed queue must not reserve padded height: " + JSON.stringify(result))
    assert(result.gapAfterTodo >= 0 && result.gapAfterTodo <= 16,
      "Todo panel must sit near composer bar, without a phantom queue gap: " + JSON.stringify(result))
    assert(result.gapBetweenPopups >= 0 && result.gapBetweenPopups <= 16,
      "Approval and Todo panels need only their designed spacing: " + JSON.stringify(result))
    assert.equal(result.allOpen, true)
    assert.equal(result.sessionBarBackground, "rgb(48, 48, 48)")
    assert.deepEqual(result.openedPanelBackgrounds, [
      result.sessionBarBackground, result.sessionBarBackground, result.sessionBarBackground,
    ], "The three expanded pill panels must share the session bar's surface color: " + JSON.stringify(result))
    assert.equal(result.matchesSessionBar, true,
      "All three panels must align with the session bar, NOT the wider composer: " + JSON.stringify(result))
    assert.equal(result.distinctFromWideComposer, true,
      "Test must distinguish the narrower session bar from the outer composer: " + JSON.stringify(result))
    assert.equal(result.gaps.length, 3)
    for (const gap of result.gaps) assert(Math.abs(gap - 8) < 1.5,
      "Three popups must have consistent 8px vertical spacing: " + JSON.stringify(result))
    console.log("PASS three popups match the session-bar width and 8px gaps:", JSON.stringify(result))
  } finally { win.destroy() }
}
run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
