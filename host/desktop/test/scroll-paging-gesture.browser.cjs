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
    const delay = Number(process.env.HH_PAGING_DELAY_MS ?? 0)
    if (!Number.isFinite(delay) || delay < 0 || delay > 1000)
      throw Error('HH_PAGING_DELAY_MS must be between 0 and 1000')
    await win.loadFile(path.resolve(__dirname, "../../../plugins/chat-workspace/dist/index.html"),
      { query: { demo: 'scroll-stress', pageDelay: String(delay) } })
    const state = await win.webContents.executeJavaScript(`(async () => {
      const pageTrace = []
      const originalDebug = console.debug
      console.debug = (...parts) => {
        if (parts[0] === '[chat-page]') pageTrace.push(parts[1])
        originalDebug(...parts)
      }
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      const delay = Number(new URLSearchParams(location.search).get('pageDelay') || '0')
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
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
      const stages = []
      const sampleStage = () => {
        const region = document.querySelector('.chat-transcript-region')
        const value = [region?.dataset.pagePhase, region?.dataset.pageRequestId,
          region?.dataset.pageDirection, region?.dataset.pageOrigin, first(), node.scrollTop]
        if (!stages.length || stages.at(-1)[0] !== value[0] || stages.at(-1)[1] !== value[1]
          || stages.at(-1)[4] !== value[4]) stages.push(value)
      }
      const settle = async (expectedFirst, retainedRow, expectedYs) => {
        let stableFrames = 0
        const deadline = performance.now() + 4500
        while (performance.now() < deadline) {
          await frame()
          sampleStage()
          const y = coordinate(retainedRow)
          const matchedY = expectedYs.find(expectedY => y !== null && Math.abs(y - expectedY) < 1.5)
          if (first() === expectedFirst && matchedY !== undefined) {
            if (++stableFrames >= 3) return { first: first(), retainedY: y,
              top: node.scrollTop, expectedFirst, expectedY: matchedY }
          } else stableFrames = 0
        }
        throw Error('Page/anchor did not settle: '+JSON.stringify({ first: first(),
          retainedRow, retainedY: coordinate(retainedRow), top: node.scrollTop, expectedFirst, expectedYs,
          pageTrace:pageTrace.slice(-12), stages:stages.slice(-14) }))
      }
      const step = async (expectedFirst, retainedRow, holdThroughPage = false, inertiaThroughPage = false) => {
        // A normal scrollbar drag ends on release. Also exercise a slow drag
        // that stays held while its page arrives: renderer corrections must
        // NOT be misclassified as new user movement.
        node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
        node.scrollTop = 0
        const beforeSkeletonY = coordinate(retainedRow)
        if (beforeSkeletonY === null) throw Error('Missing retained anchor before page request')
        // The in-flow skeleton now pulls 106px of real transcript space into
        // view. A page receipt replaces it, not a floating status overlay.
        // A 0ms response can batch the request and DOM commit into one React
        // paint. Then no loading skeleton was ever mounted, so the original
        // anchor stays at its old Y. Slower responses must reveal the slot.
        const expectedYs = delay === 0 ? [beforeSkeletonY, beforeSkeletonY + 106] : [beforeSkeletonY + 106]
        if (!holdThroughPage)
          node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
        // A continuous trackpad burst during a slow backend read must remain
        // owned by this ONE page even when the HTTP result commits mid-burst.
        const inertia = inertiaThroughPage ? setInterval(() =>
          node.dispatchEvent(new WheelEvent('wheel', {
            bubbles: true, cancelable: true, deltaY: -80,
          })), 12) : null
        try {
          const result = await settle(expectedFirst, retainedRow, expectedYs)
          if (inertia) {
            await sleep(110) // continue the same inertial burst AFTER commit
            if (Math.abs(node.scrollTop - result.top) > 1.5
              || Math.abs(coordinate(retainedRow) - result.retainedY) > 1.5)
              throw Error('Wheel inertia drifted the retained row after the page was committed')
          }
          return result
        } finally {
          if (inertia) clearInterval(inertia)
          if (holdThroughPage)
            node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
        }
      }
      const firstPage = await step('scroll-941-user', 'scroll-971-user', false, delay >= 300)
      // Pending wheel ticks at the old boundary must not create another page.
      for (let i = 0; i < 10; i++) {
        node.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, deltaMode: 0, deltaY: -100,
        }))
      }
      await sleep(200)
      const burst = { first: first(), top: node.scrollTop, y: coordinate('scroll-971-user') }
      const secondPage = await step('scroll-911-user', 'scroll-941-user', true)
      const thirdPage = await step('scroll-881-user', 'scroll-911-user')
      node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }))
      node.scrollTop = node.scrollHeight
      const viewportTop = node.getBoundingClientRect().top
      const visible = [...document.querySelectorAll('.transcript-inner > .transcript-row[data-row-id]')]
        .find(row => row.getBoundingClientRect().bottom > viewportTop)
      const anchorId = visible?.dataset.rowId
      const previousY = anchorId ? coordinate(anchorId) : null
      const newerExpectedYs = previousY === null ? [] : delay === 0
        ? [previousY, previousY - 106] : [previousY - 106]
      node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
      let newerFrames = 0
      let newerExpectedY = null
      const newerDeadline = performance.now() + 4500
      while (performance.now() < newerDeadline) {
        await frame()
        const y = anchorId ? coordinate(anchorId) : null
        const matchedY = newerExpectedYs.find(expectedY => y !== null && Math.abs(y - expectedY) < 1.5)
        if (first() === 'scroll-911-user' && matchedY !== undefined) {
          newerExpectedY = matchedY
          if (++newerFrames >= 3) break
        } else newerFrames = 0
      }
      const newerPage = { first: first(), beforeY: previousY, retainedY: anchorId ? coordinate(anchorId) : null,
        top: node.scrollTop, anchorId, newerFrames, expectedY: newerExpectedY }
      return { firstPage, burst, secondPage, thirdPage, newerPage,
        scrollHeight: node.scrollHeight, viewportHeight: node.clientHeight }
    })()`)
    console.log("SCROLL_ANCHOR_PAGING", JSON.stringify(state))
    for (const page of [state.firstPage, state.secondPage, state.thirdPage]) {
      assert.equal(page.first, page.expectedFirst, "One edge gesture should load exactly one historical page")
      assert(page.top > 1, "Prepend must preserve the visible anchor away from the top edge")
      assert(Math.abs(page.retainedY - page.expectedY) < 1.5,
        "The page must replace its in-flow skeleton without shifting the retained reading anchor")
    }
    assert.equal(state.burst.first, "scroll-941-user", "Wheel burst accidentally loaded an extra page")
    if (delay >= 300) {
      assert(Math.abs(state.burst.y - state.firstPage.retainedY) < 1.5,
        "Original wheel burst drifted the anchored row after the delayed page")
      assert(Math.abs(state.burst.top - state.firstPage.top) < 1.5,
        "Original wheel burst resumed scrolling after the delayed page")
    } else assert(Math.abs(state.burst.y - (state.firstPage.retainedY + 1000)) < 3,
      "A fresh wheel gesture after a pointer load moved more than its input distance")
    assert.equal(state.newerPage.first, "scroll-911-user", "Loading a newer page skipped history")
    assert(state.newerPage.newerFrames >= 3
      && Math.abs(state.newerPage.retainedY - state.newerPage.expectedY) < 1.5,
      "Newer page did not replace the visible loading area without losing its retained reading anchor")
  } finally { win.destroy(); app.quit() }
}
run().catch(error => { console.error(error); app.exit(1) })
