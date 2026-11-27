/* Exercise the permanent Host-owned Right Panel button in real Chromium. */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, stdio: "inherit", windowsHide: true, timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
const { buildSync } = require("esbuild")
app.commandLine.appendSwitch("disable-gpu")
async function main() {
  await app.whenReady()
  const win = new BrowserWindow({ show: false, width: 1100, height: 740,
    webPreferences: { backgroundThrottling: false } })
  try {
    win.setPosition(-2000, -2000)
    win.showInactive()
    const html = `<!doctype html><html><body><div id="root"><div id="hh-host-shell"
       data-right-panel-open="false">
      <main id="hh-host-workspace" class="hh-workspace-outlet">
        <section class="hh-chat-pane" style="width:100%;height:100%;border-top:1px solid transparent;box-sizing:border-box">
          <div class="hh-chat-container" style="width:100%;height:100%">
            <header class="chat-header">
              <h1 class="chat-header__title">Conversation</h1>
              <div class="chat-header__layout-actions">
                <button id="overview" class="chat-header__right-panel hh-overview-toggle">O</button>
              </div>
            </header>
          </div>
        </section>
      </main>
      <section id="hh-host-panel" class="hh-right-panel-slot" data-shell-open="false">
        <div class="extension-workspace">
          <header class="hh-right-panel-header"><div class="hh-extension-tabs"></div></header>
        </div>
      </section>
      <div class="hh-right-panel-split"></div>
      <button id="hh-host-right-toggle" type="button" class="hh-right-panel-toggle"
        aria-pressed="false" aria-expanded="false"></button>
      <button id="left-panel-toggle" type="button" class="hh-titlebar-navigation-toggle"
        aria-pressed="true"><svg viewBox="0 0 24 24" width="17" height="17"
        fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <path d="M5 3h4v18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" fill="currentColor" stroke="none"/>
        <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/>
      </svg></button>
    </div></div></body></html>`
    await win.loadURL("data:text/html;charset=UTF-8," + encodeURIComponent(html))
    for (const asset of [
      "package/chat-ui-react/src/presentation/chat_container/styles.css",
      "host/renderer/src/desktop_shell.css",
      "host/renderer/src/extension_tabs.css",
      "host/renderer/src/extension_panel.css",
      "package/chat-ui-react/src/presentation/navigation/split_layout.css",
    ]) await win.webContents.insertCSS(readFileSync(resolve(root, asset), "utf8"))
    const script = buildSync({ stdin: {
      contents: `import {installRightPanelHeaderToggle} from "./host/renderer/src/right_panel_header.owner.ts";
        window.installRightPanelHeaderToggle=installRightPanelHeaderToggle;`,
      resolveDir: root, sourcefile: "fixed-toggle-test.ts", loader: "ts",
    }, bundle: true, platform: "browser", format: "iife", write: false }).outputFiles[0].text
    await win.webContents.executeJavaScript(script)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const button = document.querySelector("#hh-host-right-toggle")
      const shell = document.querySelector("#hh-host-shell")
      const panel = document.querySelector("#hh-host-panel")
      const overview = document.querySelector("#overview")
      const commit = state => {
        const open = state.panel !== 'closed' || state.rail
        panel.dataset.shellOpen = String(open)
        shell.dataset.rightPanelOpen = String(open)
        shell.style.setProperty("--hh-right-panel-visible-width", open ? "480px" : "0px")
        button.setAttribute("aria-pressed", String(open))
      }
      const cleanup = window.installRightPanelHeaderToggle(button,commit)
      const originalSvg = button.querySelector("svg")
      const activeFill = originalSvg.querySelector(".hh-right-panel__active-fill")
      if (!activeFill || activeFill.getAttribute("fill") !== "currentColor" ||
          activeFill.getAttribute("stroke") !== "none")
        throw Error("Host Right icon is missing its isolated right-side fill")
      const fillColor = () => getComputedStyle(activeFill).fill
      const outlineColor = () => getComputedStyle(originalSvg).stroke
      if (fillColor() !== "none")
        throw Error("Closed Right Panel must have no segment fill")
      const left = document.getElementById("left-panel-toggle")
      const leftSvg = left.querySelector("svg")
      const leftFill = leftSvg.querySelector('path[fill="currentColor"]')
      const leftFillColor = () => getComputedStyle(leftFill).fill
      const leftOutlineColor = () => getComputedStyle(leftSvg).stroke
      if (leftFillColor() !== leftOutlineColor() ||
          getComputedStyle(left).backgroundColor !== "rgba(0, 0, 0, 0)")
        throw Error("Open Left Panel must fill only its left section without active background")
      left.setAttribute("aria-pressed", "false")
      if (leftFillColor() !== "none")
        throw Error("Closed Left Panel must have no segment fill")
      left.setAttribute("aria-pressed", "true")
      if (leftFillColor() !== leftOutlineColor())
        throw Error("Reopening Left Panel must fill the segment in outline grey")
      const first = button.getBoundingClientRect()
      const same = (a,b) => Math.abs(a-b) < .5
      const overviewRect = overview.getBoundingClientRect()
      if (!same(first.top + first.height / 2, overviewRect.top + overviewRect.height / 2))
        throw Error("Right Panel and Overview icons must share the header centerline")
      const events = []
      window.addEventListener("hh:host-right-panel-toggle", event => {
        const open = event.detail.open
        events.push(open)
      })
      for (let cycle = 0; cycle < 6; cycle++) {
        button.click()
        const open = cycle % 2 === 0
        if (events.at(-1) !== open) throw Error("Host toggle intent was incorrect")
        const rect = button.getBoundingClientRect()
        if (!same(rect.left,first.left) || !same(rect.top,first.top) ||
            !same(rect.width,first.width)) throw Error("Host icon moved on panel toggle")
        if (button.parentElement !== shell || button.querySelector("svg") !== originalSvg)
          throw Error("Right Panel icon was reparented or recreated")
        if (getComputedStyle(button).visibility !== "visible")
          throw Error("Right Panel icon became invisible when panel closed")
        if (fillColor() !== (open ? outlineColor() : "none"))
          throw Error("Right segment must be hollow when closed and outline-grey when open")
        if (!button.matches(":hover") && getComputedStyle(button).backgroundColor !== "rgba(0, 0, 0, 0)")
          throw Error("Right Panel pressed state must not paint a persistent background")
        if (!open) {
          if (overview.getBoundingClientRect().right >= rect.left)
            throw Error("Overview icon overlaps the fixed Host action")
        }
      }
      // Rapid input before any queued React repaint must not lose or duplicate
      // alternating Host intents, including while the width is transitioning.
      for (let index = 0; index < 120; index++) {
        button.click()
        const expected = index % 2 === 0
        if (events.at(-1) !== expected || panel.dataset.shellOpen !== String(expected))
          throw Error("Rapid Host toggle lost the immediate open/close intent at " + index)
      }
      button.click()
      if (events.at(-1) !== true || panel.dataset.shellOpen !== "true")
        throw Error("Right Panel cannot reopen after rapid toggling")
      cleanup()
      return { count: events.length, sameIcon: !!originalSvg }
    })()`)
    assert.deepEqual(result, { count: 127, sameIcon: true })
    console.log("Chromium: PASS permanent Right Panel button alternates across 120 rapid clicks and reopens")
  } finally {
    win.destroy()
  }
}
void main().then(() => app.quit(), error => { console.error(error); app.exit(1) })
