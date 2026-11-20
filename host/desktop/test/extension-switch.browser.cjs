/* Electron regression: the NEXT Host panel is created on click, then handed
 * directly to the extension as soon as the old backend finishes clearing.
 * Run: node host/desktop/test/extension-switch.browser.cjs
 */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const test = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (test.error) console.error(test.error)
  process.exit(test.status ?? 1)
}

const { buildSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
app.commandLine.appendSwitch("disable-background-timer-throttling")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 940, height: 760, show: false,
    paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false } })
  try {
    win.setPosition(-2000, -2000)
    win.showInactive()
    const js = buildSync({ stdin: {
      contents: 'import { createExtensionWorkspace } from "./host/desktop/src/extension_workspace.owner.ts"; import { createExtensionTabs, EXTENSION_STORE_ID } from "./host/desktop/src/extension_tabs.owner.ts"; import { createExtensionNotifications } from "./host/desktop/src/extension_notifications.owner.ts"; window.createExtensionWorkspace = (execute, contributions, copyRaw, catalogChanged, searchHistory) => createExtensionWorkspace(execute, contributions, copyRaw, catalogChanged, searchHistory, { createTabs: createExtensionTabs, createNotifications: createExtensionNotifications, extensionStoreId: EXTENSION_STORE_ID });',
      resolveDir: root, sourcefile: "host-test.ts", loader: "ts",
    }, bundle: true, format: "iife", platform: "browser", write: false,
    target: "chrome130" }).outputFiles[0].text
    const css = [
      "host/desktop/src/desktop_shell.css", "host/desktop/src/extension_panel.css",
      "host/desktop/src/extension_workspace.css",
    ].map(file => readFileSync(join(root, file), "utf8")).join("\n")
    const html = '<!doctype html><meta charset="utf-8"><style>' + css + '</style>' +
      '<div id="root"><div id="hh-host-shell" style="--hh-right-panel-visible-width:430px;--hh-right-panel-content-width:380px">' +
      '<div id="hh-host-panel" class="hh-right-panel-slot" data-panel-phase="ready" data-shell-open="true" data-rail-visible="true">' +
      '<div class="extension-workspace"><div id="hh-extension-content" class="extension-content">' +
      '<section id="hh-extension-view" class="host-contributed-view"></section></div>' +
      '<nav id="hh-extension-rail" class="extension-rail"></nav></div></div></div></div>'
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
    await win.webContents.executeJavaScript(js)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(done => setTimeout(done, ms))
      const until = async (predicate, label) => {
        for (let n = 0; n < 100; n++) {
          if (predicate()) return
          await sleep(10)
        }
        throw Error('Did not settle: ' + label)
      }
      const entries = ['alpha', 'beta'].map(id => ({
        id, installed: true, view: 'right.panel', name: id.toUpperCase(),
        description: id, version: '1', location: 'Right Panel',
        icon: 'git', capability: 'panel.right',
      }))
      const clearRequests = new Map()
      const openRequests = new Map()
      let shown = null
      let mounts = []
      const contributions = {
        current: () => shown,
        park: () => false,
        restore: () => null,
        disposeRetained: () => {},
        switchLifecycle: () => 'dispose',
        clear() {
          shown = null
          document.getElementById('hh-extension-view').replaceChildren()
        },
        async mount(id) {
          const current = document.getElementById('hh-extension-view')
          current.textContent = id.toUpperCase() + '_PANEL_UNIQUE'
          // A diff popup can use a huge z-index. It must still stay below
          // the Host's covering panel, not escape into the parent stack.
          const popup = document.createElement('div')
          popup.style.cssText = 'position:absolute;inset:0;z-index:2147483647;'
          current.append(popup)
          shown = id
          mounts.push(id)
        },
      }
      const execute = async request => {
        if (['list','install','uninstall'].includes(request.method))
          return { value: entries, error: null }
        if (request.method === 'close') return { value: true, error: null }
        if (request.method === 'clear')
          return new Promise(resolve => clearRequests.set(request.revision, () => {
            clearRequests.delete(request.revision)
            resolve({ value: true, error: null })
          }))
        if (request.method === 'open')
          return new Promise(resolve => openRequests.set(request.extensionId, () => {
            openRequests.delete(request.extensionId)
            resolve({ value: { reused: false,
              assetUrl: 'http://127.0.0.1:12345/panel.html',
              script: 'embedded.js', style: 'embedded.css' }, error: null })
          }))
        throw Error('Unexpected ' + request.method)
      }
      const workspace = window.createExtensionWorkspace(execute, contributions)
      workspace.setConversation('conversation-a')
      await until(() => document.querySelectorAll('.extension-rail-items [data-extension-id]').length === 2, 'catalog')
      const click = id => document.querySelector('.extension-rail-items [data-extension-id="' + id + '"]').click()
      const outlet = () => document.getElementById('hh-extension-view')
      const covering = () => document.getElementById('hh-extension-loading')

      click('alpha')
      const alphaCover = covering()
      const initial = { distinct: alphaCover !== outlet(), phase: alphaCover.dataset.phase,
        color: getComputedStyle(alphaCover).backgroundColor, old: outlet().textContent,
        coverTitle: alphaCover.querySelector('.extension-loading__title').textContent }
      await until(() => clearRequests.has(1) && openRequests.has('alpha'), 'alpha parallel start')
      clearRequests.get(1)()
      await until(() => covering() === null, 'alpha handoff')
      const alphaHandoff = { sameElement: outlet() === alphaCover,
        empty: !outlet().textContent, noHostLoading: !outlet().classList.contains('extension-loading'),
        stillAnimating: outlet().getAnimations().length > 0 }
      openRequests.get('alpha')()
      await until(() => outlet().textContent === 'ALPHA_PANEL_UNIQUE', 'alpha mount')

      const old = outlet()
      click('beta')
      const betaCover = covering()
      const betaStarting = { distinct: betaCover !== old,
        oldStillMounted: old.textContent === 'ALPHA_PANEL_UNIQUE',
        phase: betaCover.dataset.phase,
        compositorAnimated: betaCover.getAnimations().length === 1,
        coverIsTop: document.elementFromPoint(betaCover.getBoundingClientRect().left + 25,
          betaCover.getBoundingClientRect().top + 25) === betaCover ||
          betaCover.contains(document.elementFromPoint(betaCover.getBoundingClientRect().left + 25,
            betaCover.getBoundingClientRect().top + 25)) }
      // Probe the compositor at a deterministic midpoint rather than relying
      // on wall clock timing of an off-screen Electron test window.
      const coverAnimation = betaCover.getAnimations()[0]
      coverAnimation.pause()
      coverAnimation.currentTime = 130
      const midCoverage = parseFloat(getComputedStyle(betaCover).opacity)
      await until(() => clearRequests.has(2) && openRequests.has('beta'), 'beta parallel start')
      // New backend is ready BEFORE the old one finishes clearing.
      openRequests.get('beta')()
      await sleep(35)
      const held = { cover: covering() === betaCover, mounted: mounts.join(','),
        oldStillMounted: old.textContent === 'ALPHA_PANEL_UNIQUE',
        opacity: parseFloat(getComputedStyle(betaCover).opacity) }
      clearRequests.get(2)()
      await until(() => outlet() === betaCover && outlet().textContent === 'BETA_PANEL_UNIQUE', 'beta handoff')
      const betaDone = { sameElement: outlet() === betaCover,
        oldRemoved: !old.isConnected, noLoader: !covering(),
        mounted: outlet().textContent,
        fadeContinuing: parseFloat(getComputedStyle(betaCover).opacity) < 1 }
      coverAnimation.play()
      await sleep(330)
      const fullyCovered = parseFloat(getComputedStyle(betaCover).opacity)

      // Rapid switches: a stale clear must never promote an obsolete cover.
      click('alpha')
      const staleCover = covering()
      await until(() => clearRequests.has(3) && openRequests.has('alpha'), 'alpha race start')
      await sleep(45)
      const beforeRetarget = parseFloat(getComputedStyle(staleCover).opacity)
      click('beta')
      const finalCover = covering()
      const afterRetarget = parseFloat(getComputedStyle(finalCover).opacity)
      await until(() => clearRequests.has(4) && openRequests.has('beta'), 'beta race start')
      openRequests.get('alpha')()
      clearRequests.get(3)()
      await sleep(35)
      const stale = { reusedCover: staleCover === finalCover,
        currentCover: covering() === finalCover, stillOld: outlet().textContent === 'BETA_PANEL_UNIQUE',
        neverResetFade: afterRetarget >= beforeRetarget - 0.06 }
      clearRequests.get(4)()
      await until(() => outlet() === finalCover, 'beta race handoff')
      const beforeReady = { samePanel: outlet() === finalCover, empty: !outlet().textContent }
      openRequests.get('beta')()
      await until(() => outlet().textContent === 'BETA_PANEL_UNIQUE', 'beta race mount')
      const reload = workspace.reloadInstalled('beta')
      await until(() => clearRequests.has(5) && openRequests.has('beta'), 'agent reload started')
      clearRequests.get(5)()
      openRequests.get('beta')()
      await reload
      const reloaded = { active: outlet().textContent, mounts: mounts.join(','),
        noCover: !covering() }
      return { initial, alphaHandoff, betaStarting, midCoverage, held, betaDone, fullyCovered,
        stale, beforeReady, final: outlet().textContent, mounts, reloaded }
    })()`)
    assert.deepEqual(result.initial, {
      distinct: true, phase: "clearing", color: "rgb(16, 16, 16)",
      old: "", coverTitle: "ALPHA",
    })
    assert.deepEqual(result.alphaHandoff, { sameElement: true, empty: true,
      noHostLoading: true, stillAnimating: true })
    assert.deepEqual(result.betaStarting, {
      distinct: true, oldStillMounted: true, phase: "clearing",
      compositorAnimated: true, coverIsTop: true,
    })
    assert.equal(result.held.cover, true)
    assert.equal(result.held.mounted, "alpha")
    assert.equal(result.held.oldStillMounted, true)
    assert(result.midCoverage > 0 && result.midCoverage < 1,
      "The new panel must progressively cover the old one, not pop to opaque")
    assert.deepEqual(result.betaDone, { sameElement: true, oldRemoved: true,
      noLoader: true, mounted: "BETA_PANEL_UNIQUE", fadeContinuing: true })
    assert.equal(result.fullyCovered, 1, "The handed-off panel must finish its fade")
    assert.deepEqual(result.stale, { reusedCover: true,
      currentCover: true, stillOld: true, neverResetFade: true })
    assert.deepEqual(result.beforeReady, { samePanel: true, empty: true })
    assert.equal(result.final, "BETA_PANEL_UNIQUE")
    assert.deepEqual(result.mounts, ["alpha", "beta", "beta", "beta"])
    assert.deepEqual(result.reloaded, { active: "BETA_PANEL_UNIQUE",
      mounts: "alpha,beta,beta,beta", noCover: true })
    console.log("PASS Host creates new cover on click, opens backend in parallel, hands off SAME panel only after old clear")
  } finally { win.destroy() }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
