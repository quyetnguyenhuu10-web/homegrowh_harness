/* Isolated Electron layout regression, without starting Session or a user DB.
 * Run: node host/desktop/test/panel-motion.browser.cjs
 */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
app.commandLine.appendSwitch("disable-background-timer-throttling")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1200, height: 760, show: false,
    paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false } })
  try {
    // Chromium may stop advancing CSS transitions in a hidden window even
    // with backgroundThrottling:false. Keep it painted, but off-screen.
    win.setPosition(-2000, -2000)
    win.showInactive()
    const css = [
      "host/renderer/src/desktop_shell.css",
      "host/renderer/src/extension_panel.css",
      "host/renderer/src/extension_workspace.css",
      "package/chat-ui-react/src/presentation/navigation/split_layout.css",
      "package/chat-ui-react/src/presentation/navigation/styles.css",
    ].map(path => readFileSync(join(root, path), "utf8")).join("\n")
    const html = `<!doctype html><meta charset="utf-8"><style>${css}</style>
      <div id="root"><div id="hh-host-shell">
        <main class="hh-workspace-outlet"><div class="hh-ui hh-chat-layout"
          id="layout" data-navigation-open="true" style="--hh-navigation-width:280px">
          <div class="hh-app-rail" style="flex:0 0 56px"></div>
          <div class="left-panel-host"><div class="left-panel">
            <section class="left-panel__projects-section"><div class="hh-project-list-fold left-panel__project-list"
              data-expanded="true"><div style="height:120px">Project A</div></div></section>
          </div></div>
          <div class="hh-navigation-split"></div><div class="hh-chat-pane">Chat</div>
        </div></main>
        <div class="hh-right-panel-slot" id="hh-host-panel" data-panel-phase="closed"
          data-rail-visible="false" data-shell-open="false">
          <div class="extension-workspace"><div class="extension-content">
            <section class="extension-group"><div class="extension-group-items" data-expanded="true">
              <div style="height:125px">Installed plugin</div></div></section></div>
          <nav class="extension-rail"><button>Icon</button></nav></div>
        </div>
        <div class="hh-right-panel-split" id="hh-host-panel-split" role="separator">
          <span class="hh-right-panel-split-line"></span>
        </div>
      </div></div>`
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const shell=document.querySelector('#hh-host-shell'),panel=document.querySelector('#hh-host-panel')
      const layout=document.querySelector('#layout'),nav=document.querySelector('.left-panel-host')
      const chat=document.querySelector('.hh-chat-pane'),rail=document.querySelector('.extension-rail')
      const content=document.querySelector('.extension-content')
      const group=document.querySelector('.extension-group-items'),projects=document.querySelector('.hh-project-list-fold')
      const sleep=(ms)=>new Promise(done=>setTimeout(done,ms))
      const size=(element)=>element.getBoundingClientRect().width
      shell.style.setProperty('--hh-right-panel-visible-width','430px')
      shell.style.setProperty('--hh-right-panel-content-width','430px')
      panel.dataset.panelPhase='ready';panel.dataset.railVisible='true';panel.dataset.shellOpen='true'
      layout.dataset.navigationOpen='false'
      await sleep(100)
      const half={panel:size(panel),nav:size(nav),content:size(content),chatMargin:parseFloat(getComputedStyle(chat).marginRight)}
      await sleep(330)
      const end={panel:size(panel),nav:size(nav),rail:size(rail),content:size(content),chatMargin:parseFloat(getComputedStyle(chat).marginRight)}
      const split=document.querySelector('#hh-host-panel-split')
      const splitRect=split.getBoundingClientRect(),panelRect=panel.getBoundingClientRect()
      const splitHit=document.elementFromPoint(splitRect.left+2,splitRect.top+140)===split
      const splitAligned=Math.abs(splitRect.left-panelRect.left)<1
      const chatEdgeAccessible=splitRect.width<=4 && document.elementFromPoint(panelRect.left-2,splitRect.top+140)!==split
      layout.dataset.navigationOpen='true'
      panel.dataset.railVisible='false'
      shell.style.setProperty('--hh-right-panel-visible-width','430px')
      await sleep(350)
      const noRail={panel:size(panel),nav:size(nav),railDisplay:getComputedStyle(rail).display,
        content:size(content),railWidth:size(rail)}
      const openGroup=group.getBoundingClientRect().height,openProjects=projects.getBoundingClientRect().height
      group.dataset.expanded='false';projects.dataset.expanded='false'
      await sleep(100)
      const halfGroup={group:group.getBoundingClientRect().height,projects:projects.getBoundingClientRect().height}
      await sleep(260)
      const closedGroups={group:group.getBoundingClientRect().height,projects:projects.getBoundingClientRect().height}
      group.dataset.expanded='true';projects.dataset.expanded='true'
      await sleep(330)
      const restoredGroups={group:group.getBoundingClientRect().height,projects:projects.getBoundingClientRect().height}
      // Rapid reverse during an in-flight transition must retarget smoothly.
      panel.dataset.panelPhase='closed';panel.dataset.shellOpen='false'
      shell.style.setProperty('--hh-right-panel-visible-width','0px')
      layout.dataset.navigationOpen='false'
      await sleep(85)
      panel.dataset.panelPhase='ready';panel.dataset.shellOpen='true'
      shell.style.setProperty('--hh-right-panel-visible-width','380px')
      shell.style.setProperty('--hh-right-panel-content-width','380px')
      layout.dataset.navigationOpen='true'
      await sleep(100)
      const reversed={panel:size(panel),nav:size(nav),content:size(content),chatMargin:parseFloat(getComputedStyle(chat).marginRight)}
      await sleep(330)
      const recovered={panel:size(panel),nav:size(nav),content:size(content)}
      shell.dataset.panelResizing='true'
      shell.style.setProperty('--hh-right-panel-visible-width','310px')
      await sleep(30)
      const dragging=size(panel)
      delete shell.dataset.panelResizing
      shell.style.setProperty('--hh-right-panel-visible-width','0px')
      panel.dataset.shellOpen='false';panel.dataset.panelPhase='closed'
      await sleep(360)
      const closed={panel:size(panel),hidden:getComputedStyle(panel).visibility,splitHidden:getComputedStyle(split).display==='none'}
      return {half,end,splitHit,splitAligned,chatEdgeAccessible,noRail,openGroup,openProjects,halfGroup,closedGroups,restoredGroups,reversed,recovered,dragging,closed}
    })()`)
    assert(result.half.panel > 30 && result.half.panel < 425, `Panel did not animate: ${JSON.stringify(result)}`)
    assert(result.half.nav > 1 && result.half.nav < 278, `Navigation did not animate: ${JSON.stringify(result)}`)
    assert(Math.abs(result.half.panel - result.half.chatMargin) < 2, "Chat and panel drifted during animation")
    assert(Math.abs(result.end.panel - 430) < 2 && result.end.nav < 2, "Panel/nav did not settle")
    assert(Math.abs(result.half.content - result.end.content) < 2 && Math.abs(result.end.content - 430) < 2,
      "Content reflowed while the outer panel was revealing")
    assert(Math.abs(result.end.chatMargin - result.end.panel) < 2, "Chat reserve lost sync")
    assert(result.splitHit && result.splitAligned && result.chatEdgeAccessible,
      "Right-panel divider must stay draggable inside the panel without covering the chat scrollbar")
    assert(Math.abs(result.noRail.panel - 430) < 2 && result.noRail.railDisplay === 'none'
      && result.noRail.railWidth === 0 && result.noRail.nav > 275
      && Math.abs(result.noRail.content - 430) < 2,
      `Removing the icon rail changed the panel's allocated content width: ${JSON.stringify(result)}`)
    assert(result.halfGroup.group > 0 && result.halfGroup.group < result.openGroup
      && result.halfGroup.projects > 0 && result.halfGroup.projects < result.openProjects,
    `Expandable sections did not animate: ${JSON.stringify(result)}`)
    assert(result.closedGroups.group < 2 && result.closedGroups.projects < 2,
      "Collapsed sections did not settle at zero")
    assert(Math.abs(result.restoredGroups.group - result.openGroup) < 2
      && Math.abs(result.restoredGroups.projects - result.openProjects) < 2,
    "Expandable sections did not restore content height")
    assert(result.reversed.panel > 0 && result.reversed.panel < 378
      && result.reversed.nav > 0 && result.reversed.nav < 279
      && Math.abs(result.reversed.panel - result.reversed.chatMargin) < 2,
      "Rapid reverse did not animate in sync")
    assert(Math.abs(result.recovered.panel - 380) < 2 && result.recovered.nav > 278
      && Math.abs(result.recovered.content - 380) < 2, "Rapid reverse did not settle")
    assert(Math.abs(result.dragging - 310) < 2, "Pointer resize should bypass animation")
    assert(result.closed.panel < 2 && result.closed.hidden === "hidden" && result.closed.splitHidden, "Closed panel/divider remains visible")
    console.log("PASS smooth tabbed panel without icon rail, rapid reverse, navigation, sections, synchronized chat and drag")
  } finally { win.destroy() }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
