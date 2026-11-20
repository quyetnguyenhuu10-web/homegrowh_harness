/* Real DOM: durable extensions preserve their outlets and backend identities
 * across A -> B -> A and close/reopen; the installation store never flashes.
 * The disposable lifecycle is covered separately by extension-switch.browser.
 */
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (child.error) console.error(child.error)
  process.exit(child.status ?? 1)
}

const { buildSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ show: false, width: 960, height: 760,
    webPreferences: { backgroundThrottling: false } })
  try {
    win.setPosition(-2000, -2000)
    win.showInactive()
    const js = buildSync({ stdin: { contents:
      'import { createExtensionWorkspace } from "./host/desktop/src/extension_workspace.owner.ts"; import { createExtensionTabs, EXTENSION_STORE_ID } from "./host/desktop/src/extension_tabs.owner.ts"; import { createExtensionNotifications } from "./host/desktop/src/extension_notifications.owner.ts"; window.createExtensionWorkspace = (execute, contributions, copyRaw, catalogChanged, searchHistory) => createExtensionWorkspace(execute, contributions, copyRaw, catalogChanged, searchHistory, { createTabs: createExtensionTabs, createNotifications: createExtensionNotifications, extensionStoreId: EXTENSION_STORE_ID });',
      resolveDir: root, sourcefile: "retained-test.ts", loader: "ts" },
      bundle: true, format: "iife", platform: "browser", write: false,
      target: "chrome130" }).outputFiles[0].text
    const css = ["host/desktop/src/desktop_shell.css", "host/desktop/src/extension_panel.css",
      "host/desktop/src/extension_workspace.css"].map(file =>
      readFileSync(join(root, file), "utf8")).join("\n")
    const html = '<!doctype html><style>' + css + '</style>' +
      '<div id="hh-host-shell" style="--hh-right-panel-content-width:380px">' +
      '<div id="hh-host-panel" class="hh-right-panel-slot" data-panel-phase="ready" data-rail-visible="true">' +
      '<div class="extension-workspace"><div id="hh-extension-content" class="extension-content">' +
      '<section id="hh-extension-view" class="host-contributed-view"></section></div>' +
      '<nav id="hh-extension-rail" class="extension-rail"></nav></div></div></div>'
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
    await win.webContents.executeJavaScript(js)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const pause = ms => new Promise(done => setTimeout(done, ms))
      const until = async (predicate, label) => {
        for (let i = 0; i < 200; i++) {
          if (predicate()) return
          await pause(10)
        }
        throw Error('Timeout: ' + label)
      }
      const entries = ['alpha', 'beta'].map(id => ({ id, installed: true,
        name: id, description: id, version: '1', location: 'Right Panel',
        icon: 'git', capability: 'panel.right', view: 'right.panel',
        ...(id === 'alpha' ? { startup: 'retain' } : {}) }))
      const calls = []
      let activeBackend = null
      let nextId = 0
      const parkedBackend = new Map()
      const parkedViews = new Map()
      let shown = null
      const mounted = []
      const disposed = []
      const contributions = {
        current: () => shown,
        switchLifecycle: () => shown ? 'retain' : 'dispose',
        isRetained: id => parkedViews.has(id),
        park() {
          if (!shown) return false
          const outlet = document.getElementById('hh-extension-view')
          const holder = document.createElement('div')
          holder.hidden = true
          document.body.append(holder)
          outlet.id = 'parked-' + shown
          outlet.hidden = true
          holder.append(outlet)
          parkedViews.set(shown, { outlet, holder })
          shown = null
          return true
        },
        restore(id, placeholder) {
          const entry = parkedViews.get(id)
          if (!entry) return null
          parkedViews.delete(id)
          entry.outlet.id = 'hh-extension-view'
          entry.outlet.hidden = false
          placeholder.replaceWith(entry.outlet)
          entry.holder.remove()
          shown = id
          return entry.outlet
        },
        clear() {
          if (shown) disposed.push(shown)
          shown = null
          document.getElementById('hh-extension-view')?.replaceChildren()
        },
        disposeRetained(id) {
          for (const [key, entry] of parkedViews)
            if (!id || key === id) {
              parkedViews.delete(key)
              disposed.push(key)
              entry.outlet.remove(); entry.holder.remove()
            }
        },
        async mount(id) {
          const outlet = document.getElementById('hh-extension-view')
          const field = document.createElement('input')
          field.value = 'draft-' + id
          outlet.append(field)
          mounted.push(id)
          shown = id
        },
      }
      const execute = async request => {
        calls.push({ ...request })
        if (request.method === 'list') return { value: entries, error: null }
        if (request.method === 'clear') {
          if (activeBackend) parkedBackend.set(activeBackend.id, activeBackend)
          activeBackend = null
          return { value: true, error: null }
        }
        if (request.method === 'activate_retained') {
          const entry = parkedBackend.get(request.extensionId)
          if (!entry) return { value: false, error: null }
          if (activeBackend) parkedBackend.set(activeBackend.id, activeBackend)
          parkedBackend.delete(request.extensionId)
          activeBackend = entry
          return { value: { reused: true,
            assetUrl: 'http://127.0.0.1:12345/' + request.extensionId + '/view.html' }, error: null }
        }
        if (request.method === 'open') {
          if (parkedBackend.has(request.extensionId)) {
            activeBackend = parkedBackend.get(request.extensionId)
            parkedBackend.delete(request.extensionId)
            return { value: { reused: true }, error: null }
          }
          activeBackend = { id: request.extensionId, instance: ++nextId }
          return { value: { reused: false,
            assetUrl: 'http://127.0.0.1:12345/view.html',
            script: 'embedded.js', style: 'embedded.css' }, error: null }
        }
        if (request.method === 'reuse')
          return { value: activeBackend?.id === request.extensionId, error: null }
        if (request.method === 'close') {
          activeBackend = null
          parkedBackend.delete(request.extensionId)
          return { value: true, error: null }
        }
        throw Error('Unexpected Host call ' + request.method)
      }
      const workspace = window.createExtensionWorkspace(execute, contributions)
      workspace.setConversation('same-conversation')
      await until(() => document.querySelectorAll('.extension-rail-items [data-extension-id]').length === 2, 'catalog')
      if (mounted.length || calls.some(call => call.method === 'open'))
        throw Error('Retained extension started before workspace success')
      workspace.workspaceReady()
      await until(() => parkedViews.has('alpha') && parkedBackend.has('alpha'), 'retain startup after workspace ready')
      if (shown !== null || !document.getElementById('hh-extension-view').hidden)
        throw Error('Auto-start incorrectly opened the Right Panel')
      if (mounted.join(',') !== 'alpha' || calls.filter(call => call.method === 'open').length !== 1)
        throw Error('Startup did not mount exactly one retained extension')
      const button = id => document.querySelector('.extension-rail-items [data-extension-id="' + id + '"]')
      const outlet = () => document.getElementById('hh-extension-view')
      const catalog = document.getElementById('hh-extension-catalog')
      const invisible = () => catalog.hidden && getComputedStyle(catalog).display === 'none'
      const click = async id => {
        button(id).click()
        await until(() => contributions.current() === id && !outlet().hidden &&
          !!outlet().querySelector('input') && !document.getElementById('hh-extension-loading'),
        'activate ' + id)
        if (!invisible()) throw Error('Catalog flashed during ' + id)
      }
      await click('alpha')
      const firstA = outlet()
      firstA.querySelector('input').value = 'unsent-draft-alpha'
      const firstBackendA = activeBackend.instance
      await click('beta')
      const firstB = outlet()
      firstB.querySelector('input').value = 'unsent-draft-beta'
      const firstBackendB = activeBackend.instance
      for (let index = 0; index < 10; index++) {
        await click('alpha')
        if (outlet() !== firstA || outlet().querySelector('input').value !== 'unsent-draft-alpha'
          || activeBackend.instance !== firstBackendA)
          throw Error('Alpha lost durable DOM or backend')
        await click('beta')
        if (outlet() !== firstB || outlet().querySelector('input').value !== 'unsent-draft-beta'
          || activeBackend.instance !== firstBackendB)
          throw Error('Beta lost durable DOM or backend')
      }
      const beforeHide = calls.length
      for (let index = 0; index < 10; index++) {
        button('beta').click()
        if (!outlet().hidden || !invisible()) throw Error('Close exposed catalog')
        button('beta').click()
        if (outlet().hidden || !invisible() || outlet() !== firstB)
          throw Error('Reopen recreated durable panel')
      }
      const noHostToggleWork = calls.length === beforeHide
      window.dispatchEvent(new Event('hh:extension-collapse'))
      await pause(420)
      const collapsed = outlet() === firstB && firstB.isConnected &&
        firstB.querySelector('input').value === 'unsent-draft-beta' &&
        !disposed.length && invisible()
      window.dispatchEvent(new Event('hh:extension-expand'))
      // An explicit store visit is allowed. Choosing an already-retained
      // extension from that store must hide it in the same click turn.
      document.querySelector('.extension-catalog-toggle').click()
      if (invisible()) throw Error('Explicit catalog selection did not show store')
      button('alpha').click()
      const instantStoreHide = invisible()
      await until(() => contributions.current() === 'alpha' && outlet() === firstA && !outlet().hidden,
        'restore durable alpha from explicit catalog')
      if (!invisible()) throw Error('Store returned after durable restoration')
      const results = { initCount: nextId, mounted, disposed, collapsed,
        noHostToggleWork, hiddenStore: invisible(), instantStoreHide,
        assetBaseMatches: document.body.dataset.extensionApiBase ===
          'http://127.0.0.1:12345/alpha/',
        opens: calls.filter(c => c.method === 'open').map(c => c.extensionId),
        closes: calls.filter(c => c.method === 'close').length,
        fastSwitches: calls.filter(c => c.method === 'activate_retained').length,
      }
      return results
    })()`)
    assert.equal(result.initCount, 2, JSON.stringify(result))
    assert.deepEqual(result.mounted, ["alpha", "beta"], JSON.stringify(result))
    assert.deepEqual(result.disposed, [], JSON.stringify(result))
    assert.deepEqual(result.opens, ["alpha", "beta"], JSON.stringify(result))
    assert.equal(result.closes, 0, JSON.stringify(result))
    assert.equal(result.fastSwitches, 22, JSON.stringify(result))
    assert.equal(result.noHostToggleWork, true, JSON.stringify(result))
    assert.equal(result.collapsed, true, JSON.stringify(result))
    assert.equal(result.hiddenStore, true, JSON.stringify(result))
    assert.equal(result.instantStoreHide, true, JSON.stringify(result))
    assert.equal(result.assetBaseMatches, true, JSON.stringify(result))
    console.log("PASS durable A/B panels stay mounted after 21 switches and 10 hide/reopen cycles; no catalog flash")
  } finally { win.destroy() }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
