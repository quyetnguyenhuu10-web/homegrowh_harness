/* Browser regression: one arrival at the top requests one historical page only. */
const assert = require("node:assert/strict")
const path = require("node:path")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."), env, windowsHide: true,
    stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1100, height: 750, show: false })
  try {
    await win.loadFile(path.resolve(__dirname, "../../../plugins/chat-workspace/dist/index.html"))
    const state = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      const node = document.querySelector('.chat-transcript')
      if (!node) throw Error('Missing transcript')
      const first = () => document.querySelector('.transcript-inner > .transcript-row[data-row-id]')?.dataset.rowId
      for (let i = 0; i < 100 && first() !== 'scroll-971-user'; i++) await sleep(30)
      if (first() !== 'scroll-971-user') throw Error('Wrong initial page: '+first())
      const coordinate = id => {
        const row = [...document.querySelectorAll('.transcript-inner > .transcript-row[data-row-id]')]
          .find(item => item.dataset.rowId === id)
        return row ? row.getBoundingClientRect().top - node.getBoundingClientRect().top : null
      }
      const step = async (expectedFirst, retainedRow) => {
        node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
        node.scrollTop = 0
        await sleep(700)
        return { first: first(), retainedY: coordinate(retainedRow), top: node.scrollTop,
          expectedFirst }
      }
      const firstPage = await step('scroll-941-user', 'scroll-971-user')
      // Pending wheel ticks at the old boundary must not create another page.
      for (let i = 0; i < 10; i++) {
        node.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, deltaMode: 0, deltaY: -100,
        }))
      }
      await sleep(200)
      const burst = { first: first(), top: node.scrollTop, y: coordinate('scroll-971-user') }
      const secondPage = await step('scroll-911-user', 'scroll-941-user')
      const thirdPage = await step('scroll-881-user', 'scroll-911-user')
      node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      node.scrollTop = node.scrollHeight
      await sleep(80)
      const viewportTop = node.getBoundingClientRect().top
      const visible = [...document.querySelectorAll('.transcript-inner > .transcript-row[data-row-id]')]
        .find(row => row.getBoundingClientRect().bottom > viewportTop)
      const anchorId = visible?.dataset.rowId
      const previousY = anchorId ? coordinate(anchorId) : null
      await sleep(700)
      const newerPage = { first: first(), beforeY: previousY, retainedY: anchorId ? coordinate(anchorId) : null,
        top: node.scrollTop }
      return { firstPage, burst, secondPage, thirdPage, newerPage,
        scrollHeight: node.scrollHeight, viewportHeight: node.clientHeight }
    })()`)
    console.log("SCROLL_ANCHOR_PAGING", JSON.stringify(state))
    for (const page of [state.firstPage, state.secondPage, state.thirdPage]) {
      assert.equal(page.first, page.expectedFirst, "One edge gesture should load exactly one historical page")
      assert(page.top > 1, "Prepend must preserve the visible anchor away from the top edge")
      assert(Math.abs(page.retainedY - 18) < 1.5,
        "Visible row must remain at the exact viewport Y after loading the previous page")
    }
    assert.equal(state.burst.first, "scroll-941-user", "Wheel burst accidentally loaded an extra page")
    assert(Math.abs(state.burst.y - (18 + 1000)) < 3, "Wheel burst moved more than its own input distance")
    assert.equal(state.newerPage.first, "scroll-911-user", "Loading a newer page skipped history")
    assert(Math.abs(state.newerPage.retainedY - state.newerPage.beforeY) < 1.5,
      "Newer page did not hold the retained visible row at the same Y")
  } finally { win.destroy(); app.quit() }
}
run().catch(error => { console.error(error); app.exit(1) })
