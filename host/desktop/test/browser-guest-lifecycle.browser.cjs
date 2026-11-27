/* Actual Electron <webview> regression: parking must not detach a guest.
 * Browser uses switchLifecycle=dispose, but only tab X may remove its outlet. */
const assert = require("node:assert/strict")
const { createServer } = require("node:http")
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
const { buildSync, transformSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")

async function run() {
  const browserSource = readFileSync(join(root, "plugins/browser/src/panel/embedded.ts"), "utf8")
  const browserScript = transformSync(browserSource, {
    loader: "ts", target: "chrome130", format: "iife",
  }).code
  const browserStyle = readFileSync(join(root, "plugins/browser/src/panel/embedded.css"), "utf8")
  let pageRequests = 0
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    if (path === "/host.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end('<!doctype html><html><body><main id="outlets">' +
        '<section id="hh-extension-view" class="host-contributed-view"></section>' +
        '</main></body></html>')
    } else if (path === "/site.html") {
      ++pageRequests
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end('<!doctype html><html><head><title>Live Browser</title></head>' +
        '<body><input id="draft" value="initial"></body></html>')
    } else if (path === "/browser/embedded.js") {
      res.writeHead(200, { "content-type": "text/javascript" }); res.end(browserScript)
    } else if (path === "/browser/embedded.css") {
      res.writeHead(200, { "content-type": "text/css" }); res.end(browserStyle)
    } else if (path === "/other/embedded.js") {
      res.writeHead(200, { "content-type": "text/javascript" })
      res.end('window.hostViewRegistry.register({extensionId:"other",' +
        'switchLifecycle:"dispose",viewIds:["other.root"],mount({runtimeId}) {' +
        'const node=document.createElement("input");node.value="untouched";' +
        'document.getElementById(runtimeId).append(node);' +
        'return ()=>node.remove()}})')
    } else if (path === "/other/embedded.css") {
      res.writeHead(200, { "content-type": "text/css" }); res.end("")
    } else { res.writeHead(404); res.end() }
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const base = `http://127.0.0.1:${server.address().port}`
  let win
  try {
    await app.whenReady()
    win = new BrowserWindow({ show: false, width: 900, height: 680,
      webPreferences: { webviewTag: true, backgroundThrottling: false } })
    await win.loadURL(base + "/host.html")
    const bundle = buildSync({ stdin: {
      contents: 'import { createViewContributionOwner } from "./host/renderer/src/view_contributions.owner.ts"; window.owner = createViewContributionOwner();',
      resolveDir: root, sourcefile: "browser-guest-lifecycle.ts", loader: "ts",
    }, bundle: true, format: "iife", platform: "browser", write: false,
    target: "chrome130" }).outputFiles[0].text
    await win.webContents.executeJavaScript(bundle)
    const result = await win.webContents.executeJavaScript(`(async () => {
      window.hostViewRegistry={register(spec){window.owner.register(spec)}}
      const until = async (predicate, label) => {
        for (let i=0;i<180;i++) {
          if (predicate()) return
          await new Promise(done=>setTimeout(done,50))
        }
        throw Error("Timeout: "+label)
      }
      const mount = id => window.owner.mount(id, ${JSON.stringify(base)}+'/'+id+'/panel.html',
        'embedded.js','embedded.css')
      const placeholder = () => {
        const node=document.createElement('section')
        node.id='hh-extension-view';node.className='host-contributed-view'
        document.getElementById('outlets').append(node)
        return node
      }
      await mount('browser')
      if (window.owner.switchLifecycle()!=='dispose') throw Error('Browser must use dispose on X')
      window.dispatchEvent(new CustomEvent('hh:extension-tab-command',{detail:{
        extensionId:'browser',tabKey:3,action:'open',query:${JSON.stringify(base + "/site.html")}
      }}))
      const guest=document.querySelector('webview')
      const guestId=()=>{try{return guest?.getWebContentsId?.()||0}catch{return 0}}
      await until(()=>guestId()>0,'guest attached')
      const identity=guestId()
      const parent=guest.parentElement
      const outlet=document.getElementById('hh-extension-view')
      let disconnected=false
      const watcher=new MutationObserver(() => { if (!guest.isConnected) disconnected=true })
      watcher.observe(document.body,{childList:true,subtree:true})
      for(let i=0;i<3;i++) {
        if(!window.owner.park()) throw Error('Could not park browser')
        if(!guest.isConnected || guest.parentElement!==parent || outlet.parentElement.id!=='outlets')
          throw Error('Browser guest detached during park')
        const next=placeholder()
        if(window.owner.isRetained('other')) {
          if(!window.owner.restore('other',next)) throw Error('Could not restore other')
        } else await mount('other')
        if(!guest.isConnected || guestId()!==identity)
          throw Error('Switch to another extension replaced Browser guest')
        if(!window.owner.park()) throw Error('Could not park other')
        const restored=window.owner.restore('browser',placeholder())
        if(restored!==outlet || guestId()!==identity || guest.parentElement!==parent)
          throw Error('Switch back remounted the Browser guest')
      }
      await new Promise(done=>setTimeout(done,200))
      watcher.disconnect()
      const alive=guest.isConnected && guestId()===identity
      window.owner.clear() // The explicit close/X action owns the teardown.
      window.owner.disposeRetained()
      return {identity,alive,disconnected}
    })()`)
    assert.equal(result.alive, true, JSON.stringify(result))
    assert.equal(result.disconnected, false, JSON.stringify(result))
    assert.equal(pageRequests, 1, "Browser guest must not reload on navigation between Host tabs")
    console.log("PASS Electron Browser guest survives 3 tab switches with the same webContentsId and one page load")
  } finally {
    win?.destroy()
    await new Promise(done => server.close(done))
  }
}
void run().then(()=>app.quit(), cause=>{ console.error(cause); app.exit(1) })
