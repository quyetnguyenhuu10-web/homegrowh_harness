/* Browser regression: a tall user message cannot cover model reasoning, tools or reply. */
const assert = require("node:assert/strict")
const path = require("node:path")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: path.resolve(__dirname, "../../.."), env, windowsHide: true,
    stdio: "inherit", timeout: 40000,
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
    const report = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(done => setTimeout(done, ms))
      for (let i = 0; i < 100 && !document.querySelector('.chat-transcript'); i++) await sleep(60)
      if (!document.querySelector('.chat-transcript')) throw Error('Chat transcript did not mount')
      const prompt = Array.from({ length: 650 }, (_, n) => 'Long prompt line '+n+': full user content must remain readable').join('\\n')
      const result = await window.desktop.request({
        method: 'send', input: { type: 'send', id: 'long-user-regression',
          text: prompt, items: {}, conversationId: 'sandbox' },
      })
      if (result.error) throw Error(JSON.stringify(result.error))
      const user = () => document.querySelector('[data-row-id="long-user-regression"]')
      for (let i = 0; i < 120 && !user(); i++) await sleep(50)
      if (!user()) throw Error('Long user row not rendered')
      const viewport = document.querySelector('.chat-transcript')
      const userBubble = user().querySelector('.user-bubble')
      const nested = userBubble.querySelector('.user-bubble__content')
      let toggle = userBubble.querySelector('.user-bubble__toggle')
      for (let i = 0; i < 80 && !toggle; i++) {
        await sleep(25)
        toggle = userBubble.querySelector('.user-bubble__toggle')
      }
      if (!toggle || nested.dataset.collapsed !== 'true') throw Error('Long user message did not collapse at eight lines')
      const collapsedHeight = nested.clientHeight
      const lineHeight = Number.parseFloat(getComputedStyle(nested).lineHeight)
      if (Math.abs(collapsedHeight - lineHeight * 8) > 2) throw Error('Collapsed user message is not eight lines tall')
      if (nested.scrollHeight <= nested.clientHeight) throw Error('Collapsed user message cannot scroll')
      nested.scrollTop = nested.scrollHeight
      if (nested.scrollTop <= 0) throw Error('Nested user bubble scrolling does not work')
      toggle.click()
      await sleep(40)
      const tall = userBubble.getBoundingClientRect().height
      if (nested.dataset.collapsed !== 'false' || toggle.textContent !== 'Thu gọn') throw Error('User bubble did not expand')
      toggle.click()
      await sleep(40)
      if (nested.dataset.collapsed !== 'true' || toggle.textContent !== 'Xem thêm') throw Error('User bubble did not collapse again')
      const viewportHeight = viewport.clientHeight
      for (let i = 0; i < 120 && !document.querySelector('[data-row-id="long-user-regression-reply"] .message.assistant')?.textContent?.includes('bản xem trước'); i++)
        await sleep(50)
      const reply = document.querySelector('[data-row-id="long-user-regression-reply"] .message.assistant')
      const thinking = document.querySelector('[data-row-id="long-user-regression-thinking"]')
      if (!reply || !thinking) throw Error('Model reply or thinking missing from DOM')
      viewport.scrollTop = viewport.scrollHeight
      await sleep(150)
      const replyRect = reply.getBoundingClientRect()
      const viewportRect = viewport.getBoundingClientRect()
      const x = replyRect.left + Math.min(80, replyRect.width / 2)
      const y = Math.max(viewportRect.top + 10, Math.min(viewportRect.bottom - 10,
        replyRect.top + Math.min(replyRect.height / 2, 20)))
      const above = document.elementFromPoint(x, y)
      const aboveUser = !!above?.closest('.transcript-row--user')
      const userRect = user().getBoundingClientRect()
      const initial = { tall, collapsedHeight, viewportHeight, userPosition: getComputedStyle(user()).position,
        stickyDisabled: user().dataset.stickyOverflow === 'true',
        userRectTop: userRect.top, userRectBottom: userRect.bottom,
        replyRectTop: replyRect.top, replyRectBottom: replyRect.bottom,
        aboveUser, hit: above?.className, visible: replyRect.bottom > viewportRect.top
          && replyRect.top < viewportRect.bottom }
      // Navigate away and reopen with React's real conversation selection.
      // A direct backend 'open' alone does not exercise the UI's view binding.
      const before = document.querySelectorAll('.transcript-row').length
      const toolsBefore = document.querySelectorAll('.transcript-row--tool').length
      const navigation = document.querySelectorAll('button.left-panel__conversation')
      const byTitle = title => [...navigation].find(button => button.title === title)
      const other = byTitle('Kiểm tra streaming và scroll')
      const back = byTitle('Quyền truy cập Sandbox')
      if (!other || !back) throw Error('Sidebar conversations are not available')
      other.click()
      for (let i = 0; i < 100 && document.querySelector('.hh-chat-container')?.dataset.conversationId !== 'streaming'; i++)
        await sleep(40)
      if (document.querySelector('.hh-chat-container')?.dataset.conversationId !== 'streaming')
        throw Error('Cannot navigate to another conversation')
      back.click()
      for (let i = 0; i < 100 && (!document.querySelector('[data-row-id="long-user-regression-reply"]')
        || document.querySelector('.hh-chat-container')?.dataset.conversationId !== 'sandbox'); i++)
        await sleep(40)
      await sleep(100)
      const restoredUser = document.querySelector('[data-row-id="long-user-regression"]')
      const restoredReply = document.querySelector('[data-row-id="long-user-regression-reply"]')
      const restoredScroll = document.querySelector('.chat-transcript')
      restoredScroll.scrollTop = restoredScroll.scrollHeight
      await sleep(100)
      const restoredRect = restoredReply?.querySelector('.message.assistant')?.getBoundingClientRect()
      const restoredHit = restoredRect && document.elementFromPoint(
        restoredRect.left + Math.min(80, restoredRect.width / 2),
        restoredRect.top + Math.min(20, restoredRect.height / 2))
      return { initial, before, after: document.querySelectorAll('.transcript-row').length,
        replyExists: !!restoredReply,
        thinkingExists: !!document.querySelector('[data-row-id="long-user-regression-thinking"]'),
        toolsBefore, toolsAfter: document.querySelectorAll('.transcript-row--tool').length,
        restoredUserPosition: restoredUser && getComputedStyle(restoredUser).position,
        restoredCollapsed: restoredUser?.querySelector('.user-bubble__content')?.dataset.collapsed === 'true',
        restoredHitUser: !!restoredHit?.closest('.transcript-row--user') }
    })()`)
    console.log("LONG_USER_TRANSCRIPT", JSON.stringify(report))
    assert(report.initial.tall > report.initial.viewportHeight, "Fixture must exceed viewport height")
    assert(report.initial.collapsedHeight < report.initial.viewportHeight,
      "Collapsed message must not exceed the viewport")
    assert.equal(report.initial.userPosition, "relative")
    assert.equal(report.initial.visible, true, "Reply must be in the viewport at scroll bottom")
    assert.equal(report.initial.aboveUser, false, "User overlay covered model reply")
    assert.equal(report.replyExists, true, "Model reply lost on history replay")
    assert.equal(report.thinkingExists, true, "Model thinking lost on history replay")
    assert(report.toolsBefore > 0, "The fixture must contain tool log rows")
    assert(report.toolsAfter > 0, "Tool logs lost after switching conversations")
    assert.equal(report.restoredUserPosition, "relative", "Long prompt became sticky on history replay")
    assert.equal(report.restoredCollapsed, true, "Long prompt was not collapsed after history replay")
    assert.equal(report.restoredHitUser, false, "User covered the replayed model reply")
    console.log("PASS long user prompt preserves model rows and viewport visibility")
  } finally {
    win.destroy()
    app.quit()
  }
}
run().catch(error => { console.error(error); app.exit(1) })
