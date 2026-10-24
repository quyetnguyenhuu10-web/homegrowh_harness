/* Actual Chromium geometry for 1/2/3 notifications and their label indicators. */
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
  const win = new BrowserWindow({ width: 1000, height: 750, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    const css = fs.readFileSync(path.join(root,
      "package/chat-workspace/src/presentation/chat_container/composer_tool_tray.css"), "utf8")
    const button = (label, type) => `<button class="composer-tool-pill__item" data-panel="${type}">
      <span class="composer-reveal-text composer-tool-pill__label"><span class="composer-reveal-text__content">${label}</span></span>
      <span class="composer-tool-pill__notice"></span></button>`
    const tray = (buttons, size = 850) => `<div class="hh-chat-container" style="width:${size}px">
      <div class="composer-session-bar"><div class="composer-session-bar__headline">Đang làm việc</div>
      <div class="composer-session-bar__prompt" style="min-width:0">Kiểm tra khoảng cách</div>
      <div class="composer-tool-pill">${buttons}</div></div></div>`
    const content = tray(button("Danh sách công việc", "todo")) +
      tray(button("Yêu cầu phê duyệt từ Agent", "approval")) +
      tray(button("Tin nhắn chờ", "queued-messages")) +
      tray(button("Danh sách công việc", "todo") +
        button("Yêu cầu phê duyệt từ Agent", "approval")) +
      tray(button("Danh sách công việc", "todo") +
        button("Yêu cầu phê duyệt từ Agent", "approval") +
        button("Tin nhắn chờ", "queued-messages")) +
      tray(button("Danh sách công việc", "todo") +
        button("Yêu cầu phê duyệt từ Agent", "approval") +
        button("Tin nhắn chờ", "queued-messages"), 420)
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
      `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#222}
      .hh-chat-container{margin:20px;--hh-interface-font:Arial,sans-serif;--chat-font-size:14px;--md-composer:#303030}
      </style><style>${css}</style>${content}`))
    const result = await win.webContents.executeJavaScript(`(() => {
      return [...document.querySelectorAll('.composer-tool-pill')].map(pill => ({
        pillWidth: pill.getBoundingClientRect().width,
        rightInset: pill.parentElement.getBoundingClientRect().right -
          pill.getBoundingClientRect().right,
        barWidth: pill.parentElement.getBoundingClientRect().width,
        items: [...pill.querySelectorAll('.composer-tool-pill__item')].map(button => {
          const text = button.querySelector('.composer-tool-pill__label').getBoundingClientRect()
          const dot = button.querySelector('.composer-tool-pill__notice').getBoundingClientRect()
          const rect = button.getBoundingClientRect()
          return {
            label: button.textContent.trim(),
            width: rect.width,
            textToDot: dot.left - text.right,
            dotInside: dot.left >= rect.left && dot.right <= rect.right,
          }
        }),
      }))
    })()`)
    assert.equal(result.length, 6)
    assert.equal(result[0].items.length, 1)
    assert.equal(result[1].items.length, 1)
    assert.equal(result[2].items.length, 1)
    assert.equal(result[3].items.length, 2)
    assert.equal(result[4].items.length, 3)
    assert.equal(result[5].items.length, 3)
    for (const group of result) {
      assert(group.pillWidth > 75, "Every present pill needs room for its text and dot: " + JSON.stringify(result))
      assert(group.rightInset > 10 && group.rightInset < 20,
        "Each pill count must anchor to the same right edge, not a reserved middle slot: " + JSON.stringify(result))
    }
    assert(result[2].pillWidth < result[0].pillWidth,
      "Short queue label needs less space than Todo when alone: " + JSON.stringify(result))
    assert(result[0].pillWidth < result[1].pillWidth,
      "Long approval label needs more space than Todo when alone: " + JSON.stringify(result))
    assert(result[3].pillWidth > result[1].pillWidth,
      "Two labels must grow from one without blank reserved segments: " + JSON.stringify(result))
    assert(result[4].pillWidth > result[3].pillWidth,
      "Three labels must grow from two without re-centering: " + JSON.stringify(result))
    assert(result[5].pillWidth < result[4].pillWidth && result[5].pillWidth <= result[5].barWidth * .72 + 1,
      "Narrow composer must shrink the same pill without overflowing: " + JSON.stringify(result))
    for (const group of result) for (const item of group.items) {
      assert(item.dotInside, "Green indicator must remain within its pill: " + JSON.stringify(item))
      assert(item.textToDot >= 0 && item.textToDot < 12,
        "Green indicator must follow the label, independent of the pill width: " + JSON.stringify(item))
    }
    console.log("PASS 1/2/3 pill segments size to their text, right-align and keep indicators near labels:", JSON.stringify(result.map(x => ({ count: x.items.length, width: x.pillWidth, rightInset: x.rightInset }))))
  } finally {
    win.destroy()
  }
}
run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
