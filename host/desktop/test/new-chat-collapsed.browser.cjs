/* Real Electron/Chromium regression for Host-owned collapsed New Chat. */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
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
  const win = new BrowserWindow({ width: 1000, height: 720, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    const html = [
      '<!doctype html><html><head></head><body><div id="hh-host-shell"><main id="hh-host-workspace">',
      '<div id="hh-host-workspace-frame" data-navigation-open="true" data-application-view="home">',
      '<nav class="hh-app-rail"></nav><aside class="left-panel-host"></aside>',
      '<section class="hh-chat-pane"><div class="hh-chat-container"><header class="chat-header">',
      '<button class="chat-header__new-chat" type="button" aria-label="Cuộc trò chuyện mới">New Chat</button>',
      '<span class="chat-header__title">Conversation title</span>',
      '</header></div></section></div></main></div></body></html>',
    ].join("")
    await win.loadURL("data:text/html," + encodeURIComponent(html))
    await win.webContents.insertCSS(readFileSync(join(root, "package/chat-ui-react/src/presentation/chat_container/styles.css"), "utf8"))
    await win.webContents.insertCSS(readFileSync(join(root, "host/renderer/src/desktop_shell.css"), "utf8"))
    await win.webContents.insertCSS(readFileSync(join(root, "host/renderer/src/workspace_frame.css"), "utf8"))
    const results = await win.webContents.executeJavaScript('(() => {' +
      'const frame=document.querySelector("#hh-host-workspace-frame");' +
      'const button=document.querySelector(".chat-header__new-chat");' +
      'let clicks=0;button.addEventListener("click",()=>clicks++);' +
      'const snapshot=()=>({visible:frame.dataset.navigationOpen,display:getComputedStyle(button).display,' +
      'area:button.getBoundingClientRect().toJSON(),pointerEvents:getComputedStyle(button).pointerEvents});' +
      'const expanded=snapshot();frame.dataset.navigationOpen="false";const collapsed=snapshot();' +
      'button.click();frame.dataset.navigationOpen="true";const reopened=snapshot();' +
      'return {expanded,collapsed,reopened,clicks};})()')
    assert.equal(results.expanded.display, "none", JSON.stringify(results))
    assert.equal(results.collapsed.display, "grid", JSON.stringify(results))
    assert(results.collapsed.area.width >= 24, JSON.stringify(results))
    assert.equal(results.reopened.display, "none", JSON.stringify(results))
    assert.equal(results.clicks, 1, JSON.stringify(results))
    console.log("PASS actual Chromium Host frame New Chat display and click", JSON.stringify(results))
  } finally {
    win.destroy()
    app.quit()
  }
}
run().catch(cause => { console.error(cause); app.exit(1) })
