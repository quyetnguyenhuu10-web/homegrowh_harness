const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { readFileSync, mkdtempSync, writeFileSync, rmSync } = require("node:fs")
const { join, resolve } = require("node:path")
const { tmpdir } = require("node:os")
const { pathToFileURL } = require("node:url")

if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    env, encoding: "utf8", windowsHide: true, timeout: 20000,
  })
  process.stdout.write(result.stdout ?? "")
  process.stderr.write(result.stderr ?? "")
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
}

const { app, BrowserWindow } = require("electron")
const root = resolve(__dirname, "../../..")
const css = resolve(root, "workspace-frontend/dist/runtime.public.css")
const source = resolve(root, "package/chat-ui-react/src/presentation/chat_container/session_icons/12DotsScaleRotate.svg")
const temp = mkdtempSync(join(tmpdir(), "hh-composer-spinner-"))
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: 200, height: 150,
    webPreferences: { backgroundThrottling: false, sandbox: true },
  })
  try {
    const html = join(temp, "index.html")
    writeFileSync(html, `<!doctype html><link rel="stylesheet" href="${pathToFileURL(css).href}">
      <style>body{margin:0;background:#303030}.hh-chat-container{position:absolute;inset:0;display:flex;flex-direction:row;align-items:start;gap:12px;padding:20px}</style>
      <div class="hh-chat-container"><button id="idle" class="chat-composer__send" disabled></button>
      <button id="send" class="chat-composer__send"></button>
      <button id="busy" class="chat-composer__send" aria-busy="true" disabled><span class="chat-composer__send-spinner"></span></button></div>`)
    await win.loadFile(html)
    const state = await win.webContents.executeJavaScript(`(()=>{
      const busy=document.getElementById("busy"),dot=busy.firstElementChild;
      const color=id=>getComputedStyle(document.getElementById(id)).backgroundColor;
      const rect=dot.getBoundingClientRect(),mask=getComputedStyle(dot).maskImage;
      return { idle:color("idle"),send:color("send"),busy:color("busy"),ink:getComputedStyle(dot).backgroundColor,
        mask,rect:{x:Math.round(rect.x),y:Math.round(rect.y),width:16,height:16},image:!!busy.querySelector("img") };
    })()`)
    assert.equal(state.idle, "rgb(45, 45, 45)")
    assert.equal(state.send, "rgb(0, 122, 204)")
    assert.equal(state.busy, state.send)
    assert.equal(state.ink, "rgb(255, 255, 255)")
    assert.equal(state.image, false)
    const mask = state.mask.match(/^url\("(file:[^"]+)"\)$/)?.[1]
    assert.ok(mask, state.mask)
    assert.deepEqual(readFileSync(new URL(mask)), readFileSync(source))
    const first = await win.webContents.capturePage(state.rect, { stayAwake: true })
    await new Promise(resolve => setTimeout(resolve, 230))
    const next = await win.webContents.capturePage(state.rect, { stayAwake: true })
    assert.notDeepEqual(first.toBitmap(), next.toBitmap(), "The original SVG mask must animate")
    assert.ok(first.toBitmap().some((value, i, pixels) => i % 4 === 0 && value > 240 && pixels[i+1] > 240 && pixels[i+2] > 240),
      "White dots must actually paint in the mask")
    console.log("PASS Composer: idle gray, active and pending blue, white original animated twelve-dot CSS mask")
    win.destroy()
    app.exit(0)
  } catch (cause) {
    console.error(cause)
    win.destroy()
    app.exit(1)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
