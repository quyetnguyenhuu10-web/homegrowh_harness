const { app, BrowserWindow } = require('electron')
const { resolve } = require('node:path')
const { writeFileSync } = require('node:fs')
const audit = process.env.HH_SCROLL_HISTORY_AUDIT
if (!audit) throw Error('Missing isolated history audit directory')
app.disableHardwareAcceleration()
app.setPath('userData', resolve(audit, 'profile'))
const cachePath = process.env.HH_SCROLL_HISTORY_READONLY_DB
let supplied
if (cachePath) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(cachePath, { readOnly: true })
  try {
    supplied = db.prepare('SELECT row_json FROM display_cache_rows ORDER BY ordinal').all().map(row => JSON.parse(row.row_json))
  } finally { db.close() }
}
const count = supplied?.length ?? Number(process.env.HH_SCROLL_HISTORY_COUNT || 4000)
if (!Number.isInteger(count) || count < (supplied ? 121 : 240) || count > 4000) throw Error('Invalid history count')
const cases = JSON.parse(process.env.HH_SCROLL_HISTORY_CASES || '[["mixed",0],["tool-runs",300],["tools-only",800]]')
const reports = []
let win
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, width: 1200, height: 850,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, sandbox: true } })
  await win.loadFile(resolve(audit, 'index.html'))
  const js = code => win.webContents.executeJavaScript(code, true)
  for (let i = 0; i < 200 && !await js('!!window.historyTraversal'); i++) await new Promise(r => setTimeout(r, 25))
  win.webContents.debugger.attach('1.3')
  for (const [mode, delay] of cases) {
    await js(`window.historyTraversal.mount(${JSON.stringify(mode)},${delay},${count},${supplied ? JSON.stringify(supplied) : 'undefined'}).then(value=>{window.traversal=value;return true})`)
    for (const direction of ['older', 'newer']) {
      await js(`window.traversal.setDirection('${direction}')`)
      let stable = 0, previous = null, previousVisible = null, lastSignature = '', lastProgress = Date.now()
      const start = Date.now()
      for (let ticks = 0; ticks < count * 2; ticks++) {
        const state = await js('window.traversal.state()')
        const context = { mode, delay, direction, ticks, ...state }
        const signature = JSON.stringify([state.first, state.last, state.visibleFirst, state.top, state.pending, state.phase, state.innerScroll])
        if (signature !== lastSignature) { lastSignature = signature; lastProgress = Date.now() }
        else if (Date.now() - lastProgress > 4000) throw Error('No reading progress: ' + JSON.stringify(context))
        if (state.errors.length) throw Error(JSON.stringify(context))
        if (previous !== null && (direction === 'older' ? state.first > previous : state.first < previous))
          throw Error('History cursor reversed: ' + JSON.stringify({ previous, ...context }))
        previous = state.first
        if (previousVisible !== null && state.visibleFirst !== undefined &&
          (direction === 'older' ? state.visibleFirst > previousVisible : state.visibleFirst < previousVisible))
          throw Error('Visible reading position reversed: ' + JSON.stringify({ previousVisible, ...context }))
        if (state.visibleFirst !== undefined) previousVisible = state.visibleFirst
        const edge = direction === 'older'
          ? state.first === 0 && state.visibleFirst === 0 && state.top <= 2
          : state.last === count - 1 && state.visibleLast === count - 1 && state.maximum - state.top <= 2
        if (edge && !state.pending && state.phase !== 'received' && state.phase !== 'requested') {
          if (++stable === 3) {
            await new Promise(r => setTimeout(r, 300))
            const idle = await js('window.traversal.state()')
            if (idle.requests !== state.requests || idle.errors.length)
              throw Error('Idle layout/scrollend requested another page: ' + JSON.stringify(idle))
            reports.push({ ...context, elapsed: Date.now() - start })
            console.log('REACHED', mode, delay, direction, ticks, state.first, state.last)
            break
          }
        } else stable = 0
        const point = await js('window.traversal.point()')
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseWheel', ...point, deltaX: 0, deltaY: direction === 'older' ? -500 : 500,
        })
        await new Promise(r => setTimeout(r, 16))
        if (ticks === count * 2 - 1) throw Error('Traversal stuck: ' + JSON.stringify(await js('window.traversal.state()')))
      }
    }
  }
  writeFileSync(resolve(audit, 'result.json'), JSON.stringify({ result: 'PASS', reports }, null, 2))
  return undefined
}).catch(error => {
  writeFileSync(resolve(audit, 'failure.txt'), error.stack || String(error))
  console.error(error); process.exitCode = 1
}).finally(() => { win?.destroy(); app.exit(process.exitCode || 0) })
