/* Chromium geometry regression for the four permanent, equal-width composer pills. */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const root = path.resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1100, height: 600, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    const css = fs.readFileSync(path.join(root,
      "package/chat-ui-react/src/presentation/chat_container/composer_tool_tray.css"), "utf8")
    const item = (label, type, count = false) => `<button class="composer-tool-pill__item" data-panel="${type}">
      <span class="composer-reveal-text composer-tool-pill__label"><span class="composer-reveal-text__content">${label}</span></span>
      <span class="composer-tool-pill__notice${count ? " composer-tool-pill__notice--count" : ""}" data-pending="true">${count ? 12 : ""}</span></button>`
    const buttons = item("Danh sách công việc", "todo") +
      item("Yêu cầu từ Agent", "approval") +
      item("Đăng extension", "extension") +
      item("Tin nhắn chờ", "queued-messages", true)
    const markup = `<!doctype html><meta charset="utf-8">
      <style>html,body{margin:0;background:#111;}
      .hh-chat-container{width:calc(100% - 40px);margin:20px;
        --hh-interface-font:Arial,sans-serif;--chat-font-size:14px;--md-composer:#2a2a2a;}
      .hh-chat-container .composer-area{display:flex;flex-direction:column;}
      .hh-chat-container .chat-composer-main{height:100px;}
      .hh-chat-container .chat-composer{height:100px;position:relative;z-index:45;
        border-radius:20px;background:#2a2a2a;}</style>
      <style>${css}</style><div class="hh-chat-container"><div class="composer-area">
      <div class="composer-tool-tray"><div class="composer-tool-tray__bar">
      <div class="composer-tool-pill">${buttons}</div></div></div>
      <div class="chat-composer-main"><div class="chat-composer"></div></div></div></div>`
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(markup))
    for (const viewport of [1100, 740, 420]) {
      win.setContentSize(viewport, 600)
      const result = await win.webContents.executeJavaScript(`(() => {
        const composer = document.querySelector(".chat-composer").getBoundingClientRect()
        const bar = document.querySelector(".composer-tool-tray__bar").getBoundingClientRect()
        const group = document.querySelector(".composer-tool-pill").getBoundingClientRect()
        const items = [...document.querySelectorAll(".composer-tool-pill__item")].map(button => {
          const bounds = button.getBoundingClientRect()
          const label = button.querySelector(".composer-tool-pill__label").getBoundingClientRect()
          const content = button.querySelector(".composer-reveal-text__content").getBoundingClientRect()
          const notice = button.querySelector(".composer-tool-pill__notice").getBoundingClientRect()
          return { left: bounds.left, right: bounds.right, top: bounds.top,
            bottom: bounds.bottom, width: bounds.width,
            labelFits: content.width <= label.width + 1,
            noticeInside: notice.left >= bounds.left && notice.right <= bounds.right,
            indicatorGap: notice.left - label.right }
        })
        return { composerTop: composer.top, composerBottom: composer.bottom,
          composerLeft: composer.left, composerRight: composer.right,
          barTop: bar.top, barBottom: bar.bottom, barHeight: bar.height,
          barLeft: bar.left, barRight: bar.right,
          width: group.width, left: group.left, right: group.right, items }
      })()`)
      assert.equal(result.items.length, 4)
      assert.equal(result.barHeight, 51, "Secondary composer bar must be exactly 3px shorter (54 → 51)")
      assert(Math.abs(result.composerTop - result.barTop - 40) <= 1,
        "Upper pill bar must expose exactly 40px above composer")
      assert(Math.abs(result.barBottom - result.composerTop - 11) <= 1,
        "Upper pill bar must underlap the input by exactly 11px")
      assert(Math.abs(result.barLeft - result.composerLeft - 14) <= 1 &&
        Math.abs(result.composerRight - result.barRight - 14) <= 1,
        "Upper pill bar must be inset 14px on both sides")
      assert(Math.abs(result.items[0].left - result.left) <= 1)
      assert(Math.abs(result.items[3].right - result.right) <= 1)
      for (const pill of result.items) {
        assert(Math.abs(pill.width - result.width / 4) <= 1,
          "Every one of four pills must own exactly a quarter: " + JSON.stringify({ viewport, result }))
        assert(pill.noticeInside, "Indicator must remain inside its assigned quarter")
        assert(Math.abs(pill.top - (result.barTop + 1)) <= 1 &&
          Math.abs(pill.bottom - (result.barBottom - 11)) <= 1,
        "Each pill's hover must extend across the bar's full interior height")
        assert(pill.indicatorGap >= -1 && pill.indicatorGap <= 12,
          "Indicator must sit directly alongside the text")
        if (viewport >= 740)
          assert(pill.labelFits, "Desktop-width labels must display without truncation")
      }
      // Verify real Chromium hover fills only the hovered quarter, including
      // near the top edge, without darkening any neighboring pill.
      const second = result.items[1]
      win.webContents.sendInputEvent({ type: "mouseMove",
        x: Math.round((second.left + second.right) / 2),
        y: Math.round(second.top + 4) })
      await new Promise(resolve => setTimeout(resolve, 160))
      const hovered = await win.webContents.executeJavaScript(`[...document.querySelectorAll(".composer-tool-pill__item")].map(button => getComputedStyle(button).backgroundColor)`)
      assert(["rgb(43, 43, 43)", "rgba(43, 43, 43, 1)"].includes(hovered[1]),
        "The hovered pill must fill its own background")
      assert(hovered.every((background, index) => index === 1 || background === "rgba(0, 0, 0, 0)"),
        "Unhovered quarters must retain their base background: " + JSON.stringify(hovered))
      console.log("PASS_EQUAL_FOUR_PILLS", JSON.stringify({ viewport,
        groupWidth: result.width, widths: result.items.map(pill => pill.width) }))
    }
    const scrollCheck = await win.webContents.executeJavaScript(`(async () => {
      const tray = document.querySelector(".composer-tool-tray")
      const inspect = (height) => {
        const popup = document.createElement("div")
        popup.className = "composer-tool-tray__popup"
        popup.dataset.open = "true"
        popup.innerHTML = '<div class="composer-tool-tray__popup-content"><div style="height:' +
          height + 'px;background:#303030">Nội dung thử nghiệm</div></div>'
        tray.prepend(popup)
        const content = popup.querySelector(".composer-tool-tray__popup-content")
        return { popup, content, measure: () => ({
          clientHeight: content.clientHeight,
          scrollHeight: content.scrollHeight,
          popupHeight: popup.getBoundingClientRect().height,
          clip: getComputedStyle(popup).clipPath,
        }) }
      }
      const short = inspect(65)
      await new Promise(requestAnimationFrame)
      const first = short.measure()
      await new Promise(resolve => setTimeout(resolve, 50))
      const during = short.measure()
      await new Promise(resolve => setTimeout(resolve, 250))
      const final = short.measure()
      short.popup.remove()
      const tall = inspect(700)
      await new Promise(resolve => setTimeout(resolve, 280))
      const scrolling = tall.measure()
      tall.popup.remove()
      return { first, during, final, scrolling }
    })()`)
    for (const stage of ["first", "during", "final"]) {
      const measurement = scrollCheck[stage]
      assert(measurement.scrollHeight <= measurement.clientHeight + 1,
        "Short pill popup must never show an animation-induced scrollbar: " +
          JSON.stringify({ stage, measurement }))
      assert(measurement.clientHeight >= 65 && measurement.popupHeight >= 64,
        "Popup content must stay at its natural height during reveal: " +
          JSON.stringify({ stage, measurement }))
    }
    assert(scrollCheck.scrolling.scrollHeight > scrollCheck.scrolling.clientHeight,
      "A genuinely oversized popup must still scroll: " + JSON.stringify(scrollCheck))
    console.log("PASS_POPUP_SCROLL_FRAMES_AND_UPPER_PILL_BAR")
  } finally {
    win.destroy()
  }
}
run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
