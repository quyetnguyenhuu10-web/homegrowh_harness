/* Runs against real Chromium/Pierre Shadow DOM, local bundled assets and real backend. */
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { join } = require('node:path')
const { application: plugin } = require('../dist/plugin.cjs')
let win, root
async function run() {
  await app.whenReady()
  root = await fs.mkdtemp(join(__dirname, '.electron-'))
  await fs.writeFile(join(root, 'sample.ts'), 'export const answer = 42;\nconsole.log(answer);\n')
  const { url } = await plugin.request("open", { instanceId: 'electron', repositoryPath: root })
  win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } })
  const errors = []
  win.webContents.on('console-message', (_event, _level, message) => { if (/Error|failed/i.test(message)) errors.push(message) })
  await win.loadURL(url)
  await win.webContents.executeJavaScript(`(async () => {
    window.hostViewRegistry = { registerBuffer(id, receive) { receive({repositoryPath:${JSON.stringify(root)}}); return () => {} } };
    const css = document.createElement('link'); css.rel='stylesheet'; css.href=new URL('embedded.runtime.css',location.href); document.head.append(css);
    const element=document.createElement('main');element.id='fixture';element.style='height:600px;width:1000px';document.body.replaceChildren(element);
    await import(new URL('embedded.runtime.js',location.href).href);
    window.disposePanel=window.hhOpenFileRuntime.mount(element,new URL('./',location.href).href);
  })()`)
  const until = async (expression, label) => {
    for (let i = 0; i < 300; i++) {
      if (await win.webContents.executeJavaScript(expression)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error(label + '\n' + errors.join('\n'))
  }
  await until(`!!document.querySelector('[role=treeitem]')`, 'tree not loaded')
  await win.webContents.executeJavaScript(`document.querySelector('[role=treeitem]').click()`)
  await until(`!!document.querySelector('.of-pierre-code')?.shadowRoot?.textContent.includes('answer')`, 'Pierre did not render real source')
  const result = await win.webContents.executeJavaScript(`(() => {
    const code=document.querySelector('.of-pierre-code');
    const root=code.shadowRoot;
    return {styled:root.adoptedStyleSheets.length>0 || !!root.querySelector('style'),
      source:root.textContent.includes('42'),
      breadcrumb:document.querySelectorAll('.of-toolbar .of-crumb').length,
      chevrons:document.querySelectorAll('.of-toolbar .of-crumb-chevron').length,
      expandable:document.querySelectorAll('.of-toolbar [aria-expanded]').length};
  })()`)
  assert.equal(result.styled, true, 'Pierre shadow CSS absent')
  assert.equal(result.source, true)
  assert.ok(result.breadcrumb > 1)
  assert.equal(result.chevrons, result.breadcrumb - 1)
  assert.equal(result.expandable, 0, 'breadcrumb separators must not expand')
  await win.webContents.executeJavaScript(`window.disposePanel()`)
  console.log('PASS real Electron: lazy Pierre source renderer, Shadow DOM stylesheet and static path breadcrumbs')
}
run().then(async () => { await cleanup(); await fs.writeFile(join(__dirname, '.source-result.json'), JSON.stringify({ ok: true })); app.exit(0) }).catch(async cause => { console.error(cause); await cleanup(); await fs.writeFile(join(__dirname, '.source-result.json'), JSON.stringify({ ok: false, message: String(cause) })); app.exit(1) })
async function cleanup() {
  if (win && !win.isDestroyed()) win.destroy()
  await plugin.request("uninstall")
  if (root) await fs.rm(root, { recursive: true, force: true })
}
