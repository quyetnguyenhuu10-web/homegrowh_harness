/* Real Chromium check of the published Workspace Frontend entrance CSS.
 * Run after the Workspace Frontend build. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { createRequire } = require("node:module")
const { resolve, join } = require("node:path")
const { readFileSync, mkdtempSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")

const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const hostRequire = createRequire(resolve(root, "host/desktop/package.json"))
  const profile = mkdtempSync(join(tmpdir(), "hh-tool-entrance-"))
  const env = { ...process.env, HH_TOOL_ENTRANCE_PROFILE: profile }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const result = spawnSync(hostRequire("electron"), [__filename], {
      cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 30_000,
    })
    if (result.error) console.error(result.error)
    process.exitCode = result.status ?? 1
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
} else {
  const { app, BrowserWindow } = require("electron")
  app.disableHardwareAcceleration()
  app.setPath("userData", process.env.HH_TOOL_ENTRANCE_PROFILE)
  async function run() {
    await app.whenReady()
    const win = new BrowserWindow({ show: false, width: 640, height: 400,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, offscreen: true } })
    try {
      const css = readFileSync(resolve(root, "workspace-frontend/dist/runtime.public.css"), "utf8")
      const row = (id, attrs) => '<div id="'+id+'" class="transcript-row transcript-row--tool" '+attrs+'><div class="tool-sweep"><section class="tool-row"><button class="tool-header">Read repository files</button></section></div></div>'
      const html = '<!doctype html><style>'+css+'</style><div class="hh-chat-container" style="width:480px">'+
        row("live", 'data-tool-entering="true"') + row("history", "") + '</div>'
      await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
      const evaluate = js => win.webContents.executeJavaScript(js)
      const values = await evaluate(`(async()=>{
        const live=document.querySelector('#live > .tool-sweep'), history=document.querySelector('#history > .tool-sweep')
        const animations=live.getAnimations()
        for(const a of animations){a.pause();await a.ready}
        const sample=ms=>{
          for(const a of animations)a.currentTime=ms
          const css=getComputedStyle(live),r=live.getBoundingClientRect()
          return {opacity:Number(css.opacity),position:parseFloat(css.maskPosition),image:css.maskImage,width:r.width,height:r.height,x:r.x,y:r.y}
        }
        const names=animations.map(a=>a.animationName).sort()
        const start=sample(0), middle=sample(150), end=sample(400)
        const historical={animations:history.getAnimations().length,mask:getComputedStyle(history).maskImage}
        document.querySelector('#live').removeAttribute('data-tool-entering')
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
        const settled={mask:getComputedStyle(live).maskImage,opacity:getComputedStyle(live).opacity,name:getComputedStyle(live).animationName}
        return {names,start,middle,end,historical,settled}
      })()`)
      assert.deepEqual(values.names, ["ft-fadeIn", "hh-tool-flow-reveal"])
      assert.equal(values.start.opacity, 0)
      assert.equal(values.start.position, 100)
      assert.ok(values.middle.opacity > 0 && values.middle.opacity < 1)
      assert.ok(values.middle.position > 0 && values.middle.position < 100)
      assert.equal(values.end.opacity, 1)
      assert.equal(values.end.position, 0)
      assert.ok(values.start.image.startsWith("linear-gradient(90deg") || values.start.image.startsWith("linear-gradient(to right"), values.start.image)
      for (const field of ["width", "height", "x", "y"]) {
        assert.equal(values.start[field], values.middle[field], field)
        assert.equal(values.middle[field], values.end[field], field)
      }
      assert.deepEqual(values.historical, { animations: 0, mask: "none" })
      assert.deepEqual(values.settled, { name: "none", mask: "none", opacity: "1" })
      const debuggerPort = win.webContents.debugger
      debuggerPort.attach("1.3")
      await debuggerPort.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
      const reduced = await evaluate(`(async()=>{
        const row=document.querySelector('#live');row.dataset.toolEntering="true"
        const live=row.firstElementChild
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
        return {mask:getComputedStyle(live).maskImage,opacity:getComputedStyle(live).opacity,name:getComputedStyle(live).animationName}
      })()`)
      assert.deepEqual(reduced, { name: "none", mask: "none", opacity: "1" })
      console.log("PASS: published Chromium tool entrance uses FlowToken fade + left-to-right soft reveal; geometry stable, history static, reduced motion respected")
    } finally {
      if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach()
      win.destroy()
    }
  }
  run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
}
