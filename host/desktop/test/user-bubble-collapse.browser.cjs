/* Browser regression: rendered-line threshold, wrapped resize and nested scroll ownership. */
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
app.commandLine.appendSwitch("disable-background-timer-throttling")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1100, height: 750, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadFile(path.resolve(__dirname, "../../../plugins/chat-workspace/dist/production-web/index.html"),
      { query: { preview: "sandbox" } })
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      for (let i = 0; i < 150 && !document.querySelector('.chat-transcript'); i++) await sleep(40)
      if (!document.querySelector('.chat-transcript')) throw Error('Transcript unavailable')
      const send = async (id, text) => {
        const response = await window.desktop.request({
          method: 'send', input: { type: 'send', id, text, items: {}, conversationId: 'sandbox' },
        })
        if (response.error) throw Error(JSON.stringify(response.error))
        for (let i = 0; i < 120; i++) {
          const row = document.querySelector('[data-row-id="' + id + '"]')
          if (row?.querySelector('.user-bubble__content')) {
            await sleep(100)
            // Preview bridge allows only one active Send per conversation.
            for (let j = 0; j < 110; j++) {
              if (document.querySelector('[data-row-id="' + id + '-reply"] .message.assistant')?.textContent?.includes('bản xem trước')) break
              await sleep(30)
            }
            return row
          }
          await sleep(30)
        }
        throw Error('Missing user row: ' + id)
      }
      const eight = await send('user-eight-lines', Array.from({length: 8}, (_, i) => 'short '+i).join('\\n'))
      const eightButton = eight.querySelector('.user-bubble__toggle')
      const eightText = eight.querySelector('.user-bubble__content')
      if (eightButton || eightText.dataset.collapsed !== 'false') throw Error('Eight-line message was collapsed')

      const nine = await send('user-nine-lines', Array.from({length: 9}, (_, i) => 'short '+i).join('\\n'))
      const nineContent = nine.querySelector('.user-bubble__content')
      for (let i = 0; i < 60 && !nine.querySelector('.user-bubble__toggle'); i++) await sleep(25)
      const nineButton = nine.querySelector('.user-bubble__toggle')
      if (!nineButton || nineContent.dataset.collapsed !== 'true') throw Error('Nine lines were not collapsed')
      const transcript = document.querySelector('.chat-transcript')
      const beforeTranscriptScroll = transcript.scrollTop
      const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 75 })
      nineContent.dispatchEvent(wheel)
      if (wheel.defaultPrevented || transcript.scrollTop !== beforeTranscriptScroll)
        throw Error('Nested user scroll was intercepted by transcript')

      const wrapped = await send('user-wrapped-lines', 'wrapped text '.repeat(38))
      const wrappedBubble = wrapped.querySelector('.user-bubble')
      const wrappedContent = wrapped.querySelector('.user-bubble__content')
      wrappedBubble.style.width = '180px'
      for (let i = 0; i < 70 && wrappedContent.dataset.collapsed !== 'true'; i++) await sleep(30)
      if (wrappedContent.dataset.collapsed !== 'true') throw Error('Wrapped narrow text was not collapsed')
      wrappedBubble.style.width = '700px'
      for (let i = 0; i < 70 && wrappedContent.dataset.collapsed !== 'false'; i++) await sleep(30)
      if (wrappedContent.dataset.collapsed !== 'false' || wrappedBubble.querySelector('.user-bubble__toggle'))
        throw Error('Wrapped text was not restored when widened')
      return { eight: eightText.dataset.collapsed, nine: nineContent.dataset.collapsed,
        wrapped: wrappedContent.dataset.collapsed }
    })()`)
    console.log("USER_BUBBLE_EIGHT_LINE_REGRESSION_PASS", JSON.stringify(result))
    assert.equal(result.eight, "false")
    assert.equal(result.nine, "true")
    assert.equal(result.wrapped, "false")
  } finally {
    win.destroy()
    app.quit()
  }
}
run().catch(error => { console.error(error); app.exit(1) })
