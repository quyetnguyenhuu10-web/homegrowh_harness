const { app, BrowserWindow } = require('electron')
const { resolve } = require('node:path')
const { writeFileSync } = require('node:fs')
const audit = process.env.HH_SCROLL_HISTORY_AUDIT
if (!audit) throw Error('Missing isolated scrollbar audit directory')
app.disableHardwareAcceleration()
app.setPath('userData', resolve(audit, 'profile'))
const count = Number(process.env.HH_SCROLL_HISTORY_COUNT || 4000)
if (!Number.isInteger(count) || count < 240 || count > 4000) throw Error('History count must be 240..4000')
const cases = JSON.parse(process.env.HH_SCROLLBAR_CASES || '[[0,false],[0,true],[300,false],[300,true]]')
const reports = []
let win
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, width: 1200, height: 850,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, sandbox: true } })
  await win.loadFile(resolve(audit, 'index.html'))
  const js = code => win.webContents.executeJavaScript(code, true)
  const sleep = ms => new Promise(done => setTimeout(done, ms))
  for (let i = 0; i < 200 && !await js('!!window.historyTraversal'); i++) await sleep(25)
  win.webContents.debugger.attach('1.3')
  const mouse = data => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', data)
  for (const [delay, hold] of cases) {
    // Fresh mount for each case. No wheel input anywhere in this driver.
    await js(`window.historyTraversal.mount('mixed',${delay},${count}).then(value=>{window.traversal=value;return true})`)
    for (const direction of ['older', 'newer']) {
      await js(`window.traversal.setDirection('${direction}')`)
      let previous = null
      const samples = []
      const sample = async label => {
        const state = await js('window.traversal.state()')
        samples.push({ label, first: state.first, visible: state.visibleFirst, top: state.top, phase: state.phase, pending: state.pending })
        const context = { delay, hold, direction, previous, state, samples: samples.slice(-16) }
        if (state.errors.length) throw Error('Wrong page direction: ' + JSON.stringify(context))
        if (state.retainedAnchor && Math.abs(state.retainedAnchor.error) > 2)
          throw Error('Scrollbar page lost row/pixel anchor: ' + JSON.stringify(context))
        // One-row fractional exposure at viewport padding is not backtracking.
        if (previous !== null && state.visibleFirst !== undefined &&
          (direction === 'older' ? state.visibleFirst > previous + 1 : state.visibleFirst < previous - 1))
          throw Error('Scrollbar reading position reversed: ' + JSON.stringify(context))
        if (state.visibleFirst !== undefined) previous = state.visibleFirst
        return state
      }
      const limit = Math.ceil(count / 120) * 2 + 8
      for (let gesture = 0; gesture < limit; gesture++) {
        const before = await sample('before ' + gesture)
        const reached = direction === 'older'
          ? before.first === 0 && before.visibleFirst === 0 && before.top <= 2
          : before.last === count - 1 && before.visibleLast === count - 1 && before.maximum - before.top <= 2
        if (reached) {
          await sleep(300)
          const idle = await sample('idle')
          if (idle.requests !== before.requests) throw Error('Release/scrollend requested an extra page')
          reports.push({ delay, hold, direction, gestures: gesture, requests: idle.requests, first: idle.first, last: idle.last })
          console.log('REACHED BAR', delay, hold, direction, gesture)
          break
        }
        const bar = await js('window.traversal.scrollbar()')
        const end = direction === 'older' ? bar.top : bar.bottom
        const hit = await js(`document.elementFromPoint(${bar.x},${bar.y})?.className`)
        if (hit !== 'chat-transcript-scrollbar') throw Error('Native scrollbar hit surface was not aligned: ' + hit)
        await mouse({ type: 'mouseMoved', x: bar.x, y: bar.y })
        await mouse({ type: 'mousePressed', x: bar.x, y: bar.y, button: 'left', buttons: 1, clickCount: 1 })
        for (let step = 1; step <= 20; step++) {
          await mouse({ type: 'mouseMoved', x: bar.x, y: bar.y + (end - bar.y) * step / 20, button: 'left', buttons: 1 })
          await sleep(18)
          await sample(`move ${gesture}/${step}`)
        }
        const release = () => mouse({ type: 'mouseReleased', x: bar.x, y: end, button: 'left', buttons: 0, clickCount: 1 })
        if (!hold) await release()
        for (let wait = 0; wait < 100; wait++) {
          const state = await sample(`settle ${gesture}/${wait}`)
          if (!state.pending && state.phase !== 'received' && state.phase !== 'requested') break
          await sleep(16)
        }
        if (hold) {
          // Force late layout + input before ResizeObserver refreshes the cache.
          const settled = await js('window.traversal.state()')
          if (settled.requests !== before.requests) {
            if (!await js('window.traversal.reflowDuringDrag()')) throw Error('Missing held-pointer reflow probe')
            await sleep(100)
            await sample('late layout with held pointer')
          }
          // Continue the SAME drag after the native range/anchor has changed.
          await mouse({ type: 'mouseMoved', x: bar.x, y: end + (direction === 'older' ? -1 : 1), button: 'left', buttons: 1 })
          await sleep(40)
          await sample('held after page')
          await release()
        }
        await sleep(70)
        await sample('released')
        await js('window.traversal.clearAnchorAudit()')
        if (gesture === limit - 1) throw Error('Scrollbar traversal stuck: ' + JSON.stringify(await js('window.traversal.state()')))
      }
    }
  }
  writeFileSync(resolve(audit, 'result.json'), JSON.stringify({ result: 'PASS', input: 'scrollbar-only', reports }, null, 2))
  return undefined
}).catch(error => {
  writeFileSync(resolve(audit, 'failure.txt'), error.stack || String(error))
  console.error(error); process.exitCode = 1
}).finally(() => { win?.destroy(); app.exit(process.exitCode || 0) })
