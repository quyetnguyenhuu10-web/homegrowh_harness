/* Real Electron DOM regression: model rows must survive close and reopen. */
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
  const win = new BrowserWindow({ width: 1100, height: 780, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(path.resolve(__dirname, "../../../plugins/chat-workspace/dist/production-web/index.html"),
      { query: { preview: "sandbox" } })
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(done => setTimeout(done, ms))
      const button = () => document.querySelector(".chat-composer__model")
      const popup = () => document.querySelector(".model-dropup")
      for (let i = 0; i < 100 && !button(); i++) await sleep(60)
      if (!button()) throw Error("No model selector in production UI: " +
        JSON.stringify({ ready: document.documentElement.dataset.desktopReady,
          startupError: document.documentElement.dataset.desktopStartupError,
          html: document.body.innerHTML.slice(-950),
          error: document.querySelector('.hh-loading-error')?.textContent?.slice(0, 450),
          alerts: [...document.querySelectorAll('[role=alert]')].map(node => node.textContent?.slice(0, 160)) }))
      button().click()
      for (let i = 0; i < 100 && !popup()?.querySelector(".model-dropup__option"); i++)
        await sleep(40)
      const panel = popup()
      const first = panel?.querySelector(".model-dropup__option")
      const list = panel?.querySelector(".model-dropup__options")
      if (!first || !list) throw Error("First open did not materialize models")
      const firstCount = list.querySelectorAll(".model-dropup__option").length
      button().click()
      await sleep(30)
      const closed = {
        connected: first.isConnected, hidden: panel.hidden,
        sameRow: panel.querySelector(".model-dropup__option") === first,
        count: list.querySelectorAll(".model-dropup__option").length,
        pending: panel.dataset.modelsPending, skeleton: !!panel.querySelector(".model-dropup__skeleton"),
      }
      button().click()
      await sleep(30)
      const reopened = {
        samePanel: popup() === panel,
        sameRow: popup()?.querySelector(".model-dropup__option") === first,
        sameList: popup()?.querySelector(".model-dropup__options") === list,
        hidden: panel.hidden, pending: panel.dataset.modelsPending,
        skeleton: !!panel.querySelector(".model-dropup__skeleton"),
      }
      panel.querySelector(".model-dropup__selected-model")?.click()
      await sleep(30)
      const collapsed = {
        sameRow: first.isConnected && panel.querySelector(".model-dropup__option") === first,
        listHidden: list.hidden, computedDisplay: getComputedStyle(list).display,
      }
      panel.querySelector(".model-dropup__selected-model")?.click()
      await sleep(30)
      const expanded = {
        sameRow: panel.querySelector(".model-dropup__option") === first,
        listHidden: list.hidden,
      }
      return { firstCount, closed, reopened, collapsed, expanded }
    })()`)
    assert(result.firstCount > 0, JSON.stringify(result))
    assert.deepEqual(result.closed, {
      connected: true, hidden: true, sameRow: true, count: result.firstCount,
      pending: "false", skeleton: false,
    })
    assert.deepEqual(result.reopened, {
      samePanel: true, sameRow: true, sameList: true,
      hidden: false, pending: "false", skeleton: false,
    })
    assert.deepEqual(result.collapsed, {
      sameRow: true, listHidden: true, computedDisplay: "none",
    })
    assert.deepEqual(result.expanded, { sameRow: true, listHidden: false })
    console.log("PASS model popup rows remain mounted through close/reopen and inner collapse/expand")
  } finally {
    win.destroy()
    app.quit()
  }
}
run().catch(cause => { console.error(cause); app.exit(1) })
