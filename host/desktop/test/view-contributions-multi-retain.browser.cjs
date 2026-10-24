/* Real view-owner regression: two durable extension DOMs coexist offscreen.
 * Only an explicit dispose releases either extension.
 */
const assert = require("node:assert/strict")
const { createServer } = require("node:http")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 40000,
  })
  if (child.error) console.error(child.error)
  process.exit(child.status ?? 1)
}
const { buildSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname
    if (pathname === "/host.html") {
      res.writeHead(200, { "content-type": "text/html" })
      res.end('<!doctype html><div id="hh-extension-view"></div>')
    } else if (pathname.endsWith(".css")) {
      res.writeHead(200, { "content-type": "text/css" })
      res.end("body { color:white; }")
    } else if (/^\/(alpha|beta)\/embedded\.js$/.test(pathname)) {
      const id = pathname.split("/")[1]
      res.writeHead(200, { "content-type": "application/javascript" })
      res.end(`window.owner.register({extensionId:${JSON.stringify(id)}, switchLifecycle:'retain',
        viewIds:['one'], mount({runtimeId}) {
          window.mounts.push(${JSON.stringify(id)})
          const outlet=document.getElementById(runtimeId)
          const input=document.createElement('input')
          input.value='draft-${id}'
          outlet.append(input)
          return () => {window.disposals.push(${JSON.stringify(id)}); outlet.replaceChildren()}
        }});`)
    } else {
      res.writeHead(404); res.end()
    }
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const base = `http://127.0.0.1:${server.address().port}`
  let win
  try {
    await app.whenReady()
    win = new BrowserWindow({ show: false, width: 640, height: 460,
      webPreferences: { backgroundThrottling: false } })
    await win.loadURL(base + "/host.html")
    const bundle = buildSync({ stdin: {
      contents: 'import { createViewContributionOwner } from "./host/desktop/src/view_contributions.owner.ts"; window.createOwner = createViewContributionOwner;',
      resolveDir: root, sourcefile: "multi-retain.ts", loader: "ts",
    }, bundle: true, format: "iife", platform: "browser", write: false,
    target: "chrome130" }).outputFiles[0].text
    await win.webContents.executeJavaScript(bundle)
    const result = await win.webContents.executeJavaScript(`(async () => {
      window.owner = window.createOwner()
      window.mounts = []; window.disposals = []
      const createPlaceholder = () => {
        const placeholder=document.createElement('section')
        placeholder.id='hh-extension-view'
        document.body.append(placeholder)
        return placeholder
      }
      const base = ${JSON.stringify(base)}
      const mount = id => window.owner.mount(id, base+'/'+id+'/panel.html', 'embedded.js','embedded.css')
      await mount('alpha')
      const originalAlpha=document.querySelector('#hh-extension-view input')
      originalAlpha.value='alpha-unsaved'
      if (!window.owner.park()) throw Error('Alpha not retained')
      createPlaceholder()
      await mount('beta')
      const originalBeta=document.querySelector('#hh-extension-view input')
      originalBeta.value='beta-unsaved'
      if (!window.owner.park()) throw Error('Beta not retained')
      const firstTwo = window.owner.isRetained('alpha') && window.owner.isRetained('beta')
      for (let i=0; i<8; i++) {
        const next=i%2===0?'alpha':'beta'
        const restored=window.owner.restore(next,createPlaceholder())
        if (!restored || restored.querySelector('input') !==
          (next==='alpha'?originalAlpha:originalBeta)) throw Error('Lost retained '+next)
        if (!window.owner.park()) throw Error('Retain after restore failed')
      }
      const distinctIds = [...document.querySelectorAll('[id]')]
        .map(el => el.id).filter(id=>id.startsWith('hh-extension-view'))
      const distinct = new Set(distinctIds).size === distinctIds.length
      window.owner.disposeRetained('alpha')
      const scopedDispose = window.disposals.join(',') === 'alpha' &&
        !window.owner.isRetained('alpha') && window.owner.isRetained('beta')
      window.owner.disposeRetained()
      return { firstTwo, distinct, scopedDispose, mounts:window.mounts,
        disposals:window.disposals, noRetained:!window.owner.isRetained('beta') }
    })()`)
    assert.deepEqual(result, { firstTwo: true, distinct: true,
      scopedDispose: true, mounts: ["alpha", "beta"],
      disposals: ["alpha", "beta"], noRetained: true })
    console.log("PASS two retained extension views remain mounted, restore original drafts, and dispose independently")
  } finally {
    win?.destroy()
    await new Promise(done => server.close(done))
  }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
