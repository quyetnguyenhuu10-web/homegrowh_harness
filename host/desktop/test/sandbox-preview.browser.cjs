/* Browser regression for the actual production Chat Workspace sandbox approval preview. */
const assert = require("node:assert/strict")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: require("node:path").resolve(__dirname, "../../.."),
    env, windowsHide: true, stdio: "inherit", timeout: 30000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1200, height: 820, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    await win.loadURL("http://127.0.0.1:3094/?preview=sandbox")
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      for (let i = 0; i < 35 && !document.querySelector('.workspace-access-inline'); i++) await sleep(100)
      const approval = document.querySelector('.workspace-access-inline')
      const tool = document.querySelector('[data-tool-status="running"]')
      const buttons = approval ? [...approval.querySelectorAll('.workspace-access-inline__actions button')]
        .map(n => n.textContent) : []
      const heading = approval?.querySelector('.workspace-access-inline__title')?.textContent
      const path = approval?.querySelector('.workspace-access-inline__path')?.textContent
      const disclosure = approval?.querySelector('.workspace-access-inline__heading')
      const details = approval?.querySelector('.workspace-access-inline__details')
      const textClasses = ['__heading', '__title', '__description', '__path', '__reason', '__status',
        '__deny', '__allow']
      const textSizes = Object.fromEntries(textClasses.map(part => {
        const el = approval?.querySelector('.workspace-access-inline' + part)
        return [part, el ? getComputedStyle(el).fontSize : 'missing']
      }))
      const initiallyExpanded = disclosure?.getAttribute('aria-expanded') === 'true'
      disclosure?.click()
      for (let i = 0; i < 15 && disclosure?.getAttribute('aria-expanded') !== 'false'; i++)
        await sleep(10)
      const compactBefore = {
        background: getComputedStyle(approval).backgroundColor,
        shadow: getComputedStyle(approval).boxShadow,
        height: Math.round(approval.getBoundingClientRect().height),
        headingHeight: Math.round(disclosure.getBoundingClientRect().height),
        headingWidth: Math.round(disclosure.getBoundingClientRect().width),
        cardWidth: Math.round(approval.getBoundingClientRect().width),
        dataExpanded: approval.dataset.expanded,
      }
      const collapsed = disclosure?.getAttribute('aria-expanded') === 'false' &&
        details?.hidden && approval?.isConnected
      disclosure?.click()
      for (let i = 0; i < 15 && disclosure?.getAttribute('aria-expanded') !== 'true'; i++)
        await sleep(10)
      const reopened = disclosure?.getAttribute('aria-expanded') === 'true' &&
        !details?.hidden && approval?.isConnected
      const container = approval?.closest('.tool-group__content')
      const first = { rendered: !!approval, hasTool: !!tool, buttons, heading, path,
        initiallyExpanded, collapsed, reopened, compactBefore, textSizes,
        surface: approval ? getComputedStyle(approval).backgroundColor : '',
        ink: approval ? getComputedStyle(approval.querySelector('.workspace-access-inline__title')).color : '',
        marginLeft: approval ? getComputedStyle(approval).marginLeft : '',
        leftAligned: !!container && Math.abs(approval.getBoundingClientRect().left -
          container.getBoundingClientRect().left) < 1,
        inlinePath: approval?.querySelector('.workspace-access-inline__path') ?
          getComputedStyle(approval.querySelector('.workspace-access-inline__path')).display : '',
        footer: !!approval?.querySelector('.workspace-access-inline__footer') }
      approval?.querySelector('.workspace-access-inline__allow')?.click()
      for (let i = 0; i < 50 && !document.querySelector('[data-tool-status="completed"]'); i++) await sleep(50)
      const durable = document.querySelector('.workspace-access-inline')
      const durableHeading = durable?.querySelector('.workspace-access-inline__heading')
      const durableDetails = durable?.querySelector('.workspace-access-inline__details')
      durableHeading?.click()
      for (let i = 0; i < 15 && durableHeading?.getAttribute('aria-expanded') !== 'false'; i++)
        await sleep(10)
      const compactAfter = {
        background: getComputedStyle(durable).backgroundColor,
        shadow: getComputedStyle(durable).boxShadow,
        height: Math.round(durable.getBoundingClientRect().height),
        dataExpanded: durable.dataset.expanded,
      }
      const historyCollapsed = durableHeading?.getAttribute('aria-expanded') === 'false'
        && durableDetails?.hidden && durable?.isConnected
      durableHeading?.click()
      for (let i = 0; i < 15 && durableHeading?.getAttribute('aria-expanded') !== 'true'; i++)
        await sleep(10)
      const historyReopened = durableHeading?.getAttribute('aria-expanded') === 'true'
        && !durableDetails?.hidden && durable?.isConnected
      const done = {
        sameCard: approval === durable,
        approvalButtonsGone: !durable?.querySelector('.workspace-access-inline__actions'),
        pathPreserved: durable?.querySelector('.workspace-access-inline__path')?.textContent === path,
        historyCollapsed, historyReopened, compactAfter,
        completed: !!document.querySelector('[data-tool-status="completed"]'),
        approved: !!document.querySelector('[data-decision="approved"]'),
      }
      const bootstrap = await window.desktop?.request({ method: 'bootstrap' })
      return { first, done, title:document.title, href:location.href,
        selected:bootstrap?.value?.selectedId, approvalCount:bootstrap?.value?.pendingWorkspaceAccess?.length,
        body:document.body.innerText.slice(0,1500),
        startupError:document.documentElement.dataset.desktopStartupError }
    })()`)
    assert.equal(result.first.rendered, true, JSON.stringify(result))
    assert.equal(result.first.hasTool, true)
    assert.deepEqual(result.first.buttons, ["Từ chối", "Cho phép"])
    assert.equal(result.first.initiallyExpanded, true)
    assert.equal(result.first.collapsed, true, "Chevron must hide details without deleting tool card")
    assert.equal(result.first.reopened, true, "Chevron must reopen the same card")
    assert.equal(result.first.compactBefore.background, "rgba(0, 0, 0, 0)",
      "Collapsed row must not keep the popup background")
    assert.equal(result.first.compactBefore.shadow, "none",
      "Collapsed row must not keep a card shadow")
    assert.equal(result.first.compactBefore.dataExpanded, "false")
    assert(result.first.compactBefore.height <= 30,
      "Collapsed tool row must match the compact tool height")
    assert(result.first.compactBefore.headingWidth < result.first.compactBefore.cardWidth,
      "Collapsed row must not leave a full-width button surface")
    for (const [part, size] of Object.entries(result.first.textSizes))
      assert.equal(size, "14px", part + " must use ChatContainer font size")
    assert.match(result.first.path, /outside-workspace/)
    assert.equal(result.first.surface, "rgb(20, 20, 20)", "Card should match conversation navigation #141414")
    assert.equal(result.first.ink, "rgb(227, 227, 227)", "Title must match navigation text contrast")
    assert.equal(result.first.marginLeft, "0px", "No arbitrary card indentation")
    assert.equal(result.first.leftAligned, true, "Card must align flush with the tool group")
    assert.equal(result.first.inlinePath, "inline", "Path must not be a separate indented box")
    assert.equal(result.first.footer, true)
    assert.deepEqual(result.done, { sameCard: true, approvalButtonsGone: true,
      pathPreserved: true, historyCollapsed: true, historyReopened: true,
      compactAfter: { background: "rgba(0, 0, 0, 0)", shadow: "none",
        height: result.done.compactAfter.height, dataExpanded: "false" },
      completed: true, approved: true })
    assert(result.done.compactAfter.height <= 30,
      "Completed history must also collapse into a compact tool row")
    console.log("PASS sandbox history card keeps 14px typography, chevron and contents through approval")
  } finally { win.destroy() }
}
run().then(() => app.quit(), e => { console.error(e); app.exit(1) })

