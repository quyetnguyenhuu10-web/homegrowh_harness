/* Verify painted navigation/chat edge colors in actual Chromium, not only
 * their CSS declarations. Run: node host/desktop/test/workspace-frame-border.browser.cjs */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd:root, env, windowsHide:true, stdio:"inherit", timeout:45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({width:1100,height:700,show:false,
    paintWhenInitiallyHidden:true, webPreferences:{backgroundThrottling:false}})
  try {
    const css = ["host/renderer/src/desktop_shell.css", "host/renderer/src/workspace_frame.css"]
      .map(path => readFileSync(join(root,path),"utf8")).join("\n")
    const html = `<!doctype html><meta charset="utf-8"><style>${css}
      #hh-host-workspace { width:100%; height:100%; }
      #hh-host-shell { --left-panel-bg:#1d1d1d; --md-conversation-bg:#191919; }
      </style><div id="root"><div id="hh-host-shell">
      <main class="hh-workspace-outlet"><div id="hh-host-workspace">
      <div id="hh-host-workspace-frame" data-navigation-open="true" data-application-view="home"
        style="--hh-navigation-width:280px">
        <nav class="hh-app-rail"></nav><div class="left-panel-host"></div>
        <div class="hh-chat-pane"></div>
      </div></div></main>
      <div id="hh-host-panel" class="hh-right-panel-slot" data-shell-open="false"></div>
      </div></div>`
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const frame=document.getElementById("hh-host-workspace-frame")
      const nav=frame.querySelector(".left-panel-host"),chat=frame.querySelector(".hh-chat-pane")
      const sample=() => {
        const n=getComputedStyle(nav), c=getComputedStyle(chat)
        return {navTop:n.borderTopColor,navLeft:n.borderLeftColor,
          navWidth:n.borderLeftWidth,chatTop:c.borderTopColor,
          chatLeft:c.borderLeftColor,chatLeftWidth:c.borderLeftWidth,
          chatTopWidth:c.borderTopWidth}
      }
      const expanded=sample()
      frame.dataset.navigationOpen="false"
      await new Promise(done=>setTimeout(done,350))
      const collapsed=sample()
      frame.dataset.navigationOpen="true"
      await new Promise(done=>setTimeout(done,350))
      const reopened=sample()
      return {expanded,collapsed,reopened}
    })()`)
    const edge = "rgb(41, 41, 41)"
    for (const [phase, fields] of [
      [result.expanded,["navTop","navLeft","chatTop"]],
      [result.collapsed,["chatTop","chatLeft"]],
      [result.reopened,["navTop","navLeft","chatTop"]],
    ]) {
      for (const field of fields)
        assert.equal(phase[field],edge, `Unmatched ${field}: ${JSON.stringify(result)}`)
    }
    assert.equal(result.collapsed.navWidth,"0px","Hidden navigation must not leave a second stroke")
    // Windows 125% scaling can report a 1-device-pixel border as 0.8 CSS px.
    assert(Math.abs(Number.parseFloat(result.collapsed.chatLeftWidth) - 1) <= 0.21)
    assert(Math.abs(Number.parseFloat(result.collapsed.chatTopWidth) - 1) <= 0.21)
    assert.equal(result.expanded.chatTop,result.collapsed.chatTop)
    assert.equal(result.expanded.navLeft,result.collapsed.chatLeft)
    console.log("PASS identical 1px navigation/chat frame strokes after collapse and reopen")
  } finally { win.destroy() }
}
void run().then(()=>app.quit(),cause=>{console.error(cause);app.exit(1)})
