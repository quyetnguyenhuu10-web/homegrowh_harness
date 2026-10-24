/* Actual Chromium geometry for Todo/approval notification dots vs label edge. */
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
      tray(button("Danh sách công việc", "todo") +
        button("Yêu cầu phê duyệt từ Agent", "approval"))
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
      `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#222}
      .hh-chat-container{margin:20px;--hh-interface-font:Arial,sans-serif;--chat-font-size:14px;--md-composer:#303030}
      </style><style>${css}</style>${content}`))
    const result = await win.webContents.executeJavaScript(`(() => {
      return [...document.querySelectorAll('.composer-tool-pill')].map(pill => ({
        pillWidth: pill.getBoundingClientRect().width,
        items: [...pill.querySelectorAll('.composer-tool-pill__item')].map(button => {
          const text = button.querySelector('.composer-reveal-text__content').getBoundingClientRect()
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
    assert.equal(result.length, 3)
    assert.equal(result[0].items.length, 1)
    assert.equal(result[1].items.length, 1)
    assert.equal(result[2].items.length, 2)
    assert(result[0].pillWidth < 190, "Solo Todo must hug its text: " + JSON.stringify(result))
    assert(result[1].pillWidth <= 220.5, "Solo approval stays within responsive width cap")
    assert(result[2].items[0].width < result[2].items[1].width,
      "Todo and approval should use their own label widths")
    for (const group of result) for (const item of group.items) {
      assert(item.dotInside, "Green indicator must remain within its pill: " + JSON.stringify(item))
      if (item.textToDot >= 0) assert(item.textToDot < 12,
        "Green indicator should sit near its text, not in unused button width: " + JSON.stringify(item))
    }
    console.log("PASS Todo and Agent approval pills hug their labels; green dots stay close to text")
  } finally {
    win.destroy()
  }
}
run().then(() => app.quit(), error => { console.error(error); app.exit(1) })
