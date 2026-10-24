/* Renderer lifecycle regression: navigating conversations must preserve an
 * already-mounted extension whenever its own repository scope is unchanged.
 * Run: node host/desktop/test/extension-conversation-reuse.browser.cjs
 */
const assert = require("node:assert/strict")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const run = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
  })
  if (run.error) console.error(run.error)
  process.exit(run.status ?? 1)
}

const { buildSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
app.commandLine.appendSwitch("disable-background-timer-throttling")

async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 930, height: 710, show: false,
    webPreferences: { backgroundThrottling: false }, paintWhenInitiallyHidden: true })
  try {
    win.setPosition(-2000, -2000)
    win.showInactive()
    const js = buildSync({ stdin: {
      contents: 'import { createExtensionWorkspace } from "./host/desktop/src/extension_workspace.owner.ts"; window.createExtensionWorkspace = createExtensionWorkspace;',
      resolveDir: root, sourcefile: "extension-conversation-reuse.ts", loader: "ts",
    }, bundle: true, format: "iife", platform: "browser", write: false,
    target: "chrome130" }).outputFiles[0].text
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(`<!doctype html>
      <body><div id="hh-host-shell"><div id="hh-host-panel">
      <div class="extension-workspace"><div id="hh-extension-content" class="extension-content">
      <section id="hh-extension-view" class="host-contributed-view"></section></div>
      <nav id="hh-extension-rail" class="extension-rail"></nav></div></div></div></body>`))
    await win.webContents.executeJavaScript(js)
    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
      const until = async (predicate, label) => {
        for (let i = 0; i < 100; i++) {
          if (predicate()) return
          await sleep(10)
        }
        throw Error('Did not settle: ' + label)
      }
      const contexts = new Map([
        ['git-a', 'D:/example/repo-a'], ['git-b', 'D:/example/repo-a'],
        ['git-c', 'D:/example/repo-b'],
        ['web-a', 'D:/example/repo-a'], ['web-b', 'D:/example/repo-b'],
        ['web-c', 'D:/example/repo-b'],
        ['codex-a', 'D:/example/repo-b'], ['codex-b', 'D:/example/repo-a'],
        ['codex-c', 'D:/example/repo-a'],
      ])
      const entries = [
        { id: 'github', name: 'Git View', capability: 'panel.right' },
        { id: 'chatgpt-web', name: 'ChatGPT Web', capability: 'models.register' },
        { id: 'codex-gateway', name: 'Codex', capability: 'models.register' },
      ].map(item => ({ ...item, installed: true, view: 'right.panel',
        description: item.name, version: '1', location: 'Right Panel', icon: 'git' }))
      const calls = []
      const mounted = []
      const disposed = []
      let backend = null
      let shown = null
      let nextId = 0
      const contributions = {
        current: () => shown,
        park: () => false,
        restore: () => null,
        switchLifecycle: () => 'dispose',
        clear() {
          if (shown !== null) disposed.push(shown)
          shown = null
          document.getElementById('hh-extension-view')?.replaceChildren()
        },
        async mount(id, url) {
          const outlet = document.getElementById('hh-extension-view')
          const marker = document.createElement('input')
          marker.setAttribute('data-extension-state', id)
          marker.value = 'unsaved-' + id
          outlet.append(marker)
          mounted.push({ id, url })
          shown = id
        },
      }
      const execute = async request => {
        calls.push({ ...request })
        if (request.method === 'list') return { value: entries, error: null }
        if (request.method === 'reuse') {
          const repositoryPath = contexts.get(request.conversationId)
          if (!repositoryPath) throw Error('Unknown conversation ' + request.conversationId)
          const samePlugin = backend?.extensionId === request.extensionId
          return { value: Boolean(samePlugin &&
            (request.extensionId !== 'github' || backend.repositoryPath === repositoryPath)), error: null }
        }
        if (request.method === 'clear' || request.method === 'close') {
          backend = null
          return { value: true, error: null }
        }
        if (request.method === 'open') {
          const repositoryPath = contexts.get(request.conversationId)
          if (!repositoryPath) throw Error('Unknown conversation ' + request.conversationId)
          const samePlugin = backend?.extensionId === request.extensionId
          const repoIndependent = request.extensionId !== 'github'
          if (samePlugin && (repoIndependent || backend.repositoryPath === repositoryPath))
            return { value: { extensionId: request.extensionId, reused: true,
              instanceId: backend.instanceId }, error: null }
          backend = { extensionId: request.extensionId, repositoryPath,
            instanceId: 'instance-' + ++nextId }
          return { value: { extensionId: request.extensionId, reused: false,
            instanceId: backend.instanceId,
            assetUrl: 'http://127.0.0.1:12345/' + backend.instanceId + '/panel.html',
            script: 'embedded.js', style: 'embedded.css' }, error: null }
        }
        throw Error('Unexpected Host command: ' + request.method)
      }
      const workspace = window.createExtensionWorkspace(execute, contributions)
      await until(() => document.querySelectorAll('.host-contributed-action').length === 3, 'catalog')
      const button = id => document.querySelector('.host-contributed-action[data-extension-id="' + id + '"]')
      const outlet = () => document.getElementById('hh-extension-view')
      const cover = () => document.getElementById('hh-extension-loading')
      const select = async (id, conversationId) => {
        workspace.setConversation(conversationId)
        button(id).click()
        await until(() => contributions.current() === id && outlet().querySelector('input'), 'mount ' + id)
        await until(() => !cover(), 'cover ' + id)
      }
      const snapshot = () => ({
        element: outlet(), input: outlet().querySelector('input'),
        draft: outlet().querySelector('input')?.value,
        mountCount: mounted.length, disposeCount: disposed.length,
        clearCount: calls.filter(item => item.method === 'clear').length,
        closeCount: calls.filter(item => item.method === 'close').length,
        openCount: calls.filter(item => item.method === 'open').length,
        backendId: backend?.instanceId,
      })
      const transition = async (conversationId, label) => {
        workspace.setConversation(conversationId)
        await sleep(160)
        await until(() => !cover(), 'cover during ' + label)
        return snapshot()
      }
      const stable = (before, after) => ({
        sameOutlet: before.element === after.element,
        sameInput: before.input === after.input,
        keptDraft: after.input?.value === before.draft,
        sameBackend: before.backendId === after.backendId,
        noRemount: before.mountCount === after.mountCount,
        noDispose: before.disposeCount === after.disposeCount,
        noClear: before.clearCount === after.clearCount,
        noClose: before.closeCount === after.closeCount,
        noOpen: before.openCount === after.openCount,
      })
      const hide = async (id, label) => {
        button(id).click() // Clicking the active action must hide, NOT unmount.
        await until(() => outlet().hidden && !cover(), 'hide ' + label)
        const hidden = snapshot()
        // Refreshing the catalog during a close must not reveal the store.
        document.querySelector('.extension-search-row input').dispatchEvent(new Event('input'))
        return { ...hidden, hidden: outlet().hidden,
          catalogHidden: document.getElementById('hh-extension-catalog').hidden,
          connected: hidden.element.isConnected && hidden.input?.isConnected,
          inactiveAction: button(id).dataset.active !== 'true' }
      }
      const reopen = async (id, label) => {
        button(id).click() // The very same action must recover its retained DOM.
        await until(() => !outlet().hidden && !cover() &&
          contributions.current() === id && outlet().querySelector('input'), 'reopen ' + label)
        return snapshot()
      }

      await select('github', 'git-a')
      outlet().querySelector('input').value = 'git changes not committed'
      const gitStart = snapshot()
      const gitSame = await transition('git-b', 'same Git repository')
      const sameGit = stable(gitStart, gitSame)
      const gitHiddenSame = await hide('github', 'Git same repository')
      const gitHideSame = stable(gitSame, gitHiddenSame)
      const gitReopenSame = await reopen('github', 'Git same repository')
      const gitShowSame = stable(gitHiddenSame, gitReopenSame)
      const gitDifferent = await transition('git-c', 'different Git repository')
      const differentGit = {
        remounted: gitDifferent.mountCount === gitReopenSame.mountCount + 1,
        newOutlet: gitDifferent.element !== gitReopenSame.element,
        newBackend: gitDifferent.backendId !== gitReopenSame.backendId,
        oldDetached: !gitReopenSame.element.isConnected,
      }

      // Navigating while the Git view is hidden must NOT retain a repository-
      // scoped UI from the wrong repository when the action is reopened.
      const gitHiddenDifferent = await hide('github', 'Git before hidden repository change')
      const gitHideDifferent = stable(gitDifferent, gitHiddenDifferent)
      workspace.setConversation('git-a')
      workspace.setConversation('git-b') // Final destination is repo-a.
      await sleep(35)
      const gitWhileHidden = snapshot()
      const gitHiddenNavigation = stable(gitHiddenDifferent, gitWhileHidden)
      const gitReopenDifferent = await reopen('github', 'Git after hidden repository change')
      const gitShowDifferent = {
        remounted: gitReopenDifferent.mountCount === gitWhileHidden.mountCount + 1,
        newOutlet: gitReopenDifferent.element !== gitWhileHidden.element,
        newBackend: gitReopenDifferent.backendId !== gitWhileHidden.backendId,
        oldDetached: !gitWhileHidden.element.isConnected,
        newDraft: gitReopenDifferent.draft === 'unsaved-github',
      }

      await select('chatgpt-web', 'web-a')
      outlet().querySelector('input').value = 'chatgpt key form still editing'
      const webStart = snapshot()
      const webOtherRepo = await transition('web-b', 'ChatGPT other repository')
      const webSameRepo = await transition('web-c', 'ChatGPT same repository')
      const web = { differentRepo: stable(webStart, webOtherRepo),
        sameRepo: stable(webOtherRepo, webSameRepo) }
      const webHidden = await hide('chatgpt-web', 'ChatGPT Web')
      workspace.setConversation('web-a') // Return to another repository while hidden.
      const webHiddenNavigation = snapshot()
      const webReopened = await reopen('chatgpt-web', 'ChatGPT Web across repository')
      const webHide = stable(webSameRepo, webHidden)
      const webWhileHidden = stable(webHidden, webHiddenNavigation)
      const webShow = stable(webHiddenNavigation, webReopened)

      await select('codex-gateway', 'codex-a')
      outlet().querySelector('input').value = 'codex oauth draft still editing'
      const codexStart = snapshot()
      const codexOtherRepo = await transition('codex-b', 'Codex other repository')
      const codexSameRepo = await transition('codex-c', 'Codex same repository')
      const codex = { differentRepo: stable(codexStart, codexOtherRepo),
        sameRepo: stable(codexOtherRepo, codexSameRepo) }
      const codexHidden = await hide('codex-gateway', 'Codex')
      workspace.setConversation('codex-a') // Change repo while hidden.
      const codexHiddenNavigation = snapshot()
      const codexReopened = await reopen('codex-gateway', 'Codex across repository')
      const codexHide = stable(codexSameRepo, codexHidden)
      const codexWhileHidden = stable(codexHidden, codexHiddenNavigation)
      const codexShow = stable(codexHiddenNavigation, codexReopened)

      // Full rail collapse must hide synchronously, and must not synchronously
      // dispose a plugin or wait for the Host backend. A quick reopen cancels
      // cleanup, retaining the already-mounted setup form.
      const beforeCollapse = snapshot()
      window.dispatchEvent(new Event('hh:extension-collapse'))
      const collapsedNow = { hidden: outlet().hidden,
        catalogHidden: document.getElementById('hh-extension-catalog').hidden,
        noDispose: disposed.length === beforeCollapse.disposeCount,
        noClear: calls.filter(item => item.method === 'clear').length === beforeCollapse.clearCount,
        sameBackend: backend?.instanceId === beforeCollapse.backendId }
      window.dispatchEvent(new Event('hh:extension-expand'))
      await sleep(410)
      const canceledCleanup = stable(beforeCollapse, snapshot())
      button('codex-gateway').click()
      await until(() => !outlet().hidden && !!outlet().querySelector('input'), 'reopen after quick collapse')
      const recovered = stable(beforeCollapse, snapshot())
      window.dispatchEvent(new Event('hh:extension-collapse'))
      const deferredNow = { hidden: outlet().hidden,
        catalogHidden: document.getElementById('hh-extension-catalog').hidden,
        stillConnected: beforeCollapse.input?.isConnected,
        noDispose: disposed.length === beforeCollapse.disposeCount,
        noClear: calls.filter(item => item.method === 'clear').length === beforeCollapse.clearCount }
      await until(() => disposed.length > beforeCollapse.disposeCount &&
        calls.filter(item => item.method === 'clear').length > beforeCollapse.clearCount,
        'deferred collapsed extension cleanup')
      const deferredLater = { disposed: !beforeCollapse.input?.isConnected,
        closed: backend === null, clearCalled: calls.some(item =>
          item.method === 'clear' && item.extensionId === 'codex-gateway') }

      const catalogAction = document.querySelector('.extension-catalog-toggle')
      catalogAction.click()
      const explicitCatalogVisible = !document.getElementById('hh-extension-catalog').hidden
      catalogAction.click()
      const explicitCatalogClosed = document.getElementById('hh-extension-catalog').hidden
      return { explicitCatalogVisible, explicitCatalogClosed,
        sameGit, differentGit, gitHideSame, gitShowSame, gitHideDifferent,
        gitHiddenNavigation, gitShowDifferent, web, webHide, webWhileHidden, webShow,
        codex, codexHide, codexWhileHidden, codexShow, collapsedNow,
        canceledCleanup, recovered, deferredNow, deferredLater,
        hiddenViewsRetained: [gitHiddenSame, gitHiddenDifferent, webHidden, codexHidden]
          .every(item => item.hidden && item.catalogHidden && item.connected && item.inactiveAction),
        mounts: mounted.map(item => item.id),
        clears: calls.filter(item => item.method === 'clear').length }
    })()`)
    const allStable = { sameOutlet: true, sameInput: true, keptDraft: true,
      sameBackend: true, noRemount: true, noDispose: true, noClear: true,
      noClose: true, noOpen: true }
    assert.deepEqual(result.sameGit, allStable,
      `Switching Git conversations within one repository reloaded its UI: ${JSON.stringify(result)}`)
    assert.deepEqual(result.differentGit, { remounted: true, newOutlet: true,
      newBackend: true, oldDetached: true },
    `Git did not refresh for another repository: ${JSON.stringify(result)}`)
    assert.equal(result.hiddenViewsRetained, true,
      `Clicking the same action must hide without detaching its UI: ${JSON.stringify(result)}`)
    assert.deepEqual(result.gitShowDifferent, { remounted: true, newOutlet: true,
      newBackend: true, oldDetached: true, newDraft: true },
      `Hidden Git repository change failed to remount: ${JSON.stringify(result)}`)
    for (const [name, comparison] of Object.entries({
      gitHideSame: result.gitHideSame, gitShowSame: result.gitShowSame,
      gitHideDifferent: result.gitHideDifferent, gitHiddenNavigation: result.gitHiddenNavigation,
      ...result.web, webHide: result.webHide, webWhileHidden: result.webWhileHidden,
      webShow: result.webShow,
      ...result.codex, codexHide: result.codexHide,
      codexWhileHidden: result.codexWhileHidden, codexShow: result.codexShow,
    }))
      assert.deepEqual(comparison, allStable,
        `Hidden/reopened extension lost its DOM, draft or backend (${name}): ${JSON.stringify(result)}`)
    assert.deepEqual(result.collapsedNow, {
      hidden: true, catalogHidden: true, noDispose: true, noClear: true, sameBackend: true,
    }, 'Full collapse must hide without running cleanup on the click stack')
    assert.deepEqual(result.canceledCleanup, allStable,
      'Reopening the rail before deferred cleanup must retain the old instance')
    assert.deepEqual(result.recovered, allStable,
      'Quickly reopened model extension must retain its draft and backend')
    assert.deepEqual(result.deferredNow, {
      hidden: true, catalogHidden: true, stillConnected: true, noDispose: true, noClear: true,
    }, 'Cleanup must not run synchronously with the collapse event')
    assert.deepEqual(result.deferredLater, {
      disposed: true, closed: true, clearCalled: true,
    }, 'Cleanup must run after collapse even when no new extension is opened')
    assert.equal(result.explicitCatalogVisible, true, 'Explicit store click must still open the catalog')
    assert.equal(result.explicitCatalogClosed, true, 'Store toggle must hide without a closing flash')
    assert.deepEqual(result.mounts, ['github', 'github', 'github', 'chatgpt-web', 'codex-gateway'])
    console.log('PASS hidden reuse and full collapse hide-first/deferred teardown')
  } finally { win.destroy() }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
