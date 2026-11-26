/* Run after building SDK + Workspace Frontend:
 * node package/chat-ui-react/tests/scrollbar-appearance.electron.cjs
 */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { createRequire } = require("node:module")
const { resolve, join } = require("node:path")
const { readFileSync, mkdtempSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")

const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const hostRequire = createRequire(resolve(root, "host/desktop/package.json"))
  const profile = mkdtempSync(join(tmpdir(), "hh-scrollbar-browser-"))
  const env = { ...process.env, HH_SCROLLBAR_BROWSER_PROFILE: profile }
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
  app.setPath("userData", process.env.HH_SCROLLBAR_BROWSER_PROFILE)
  async function run() {
    await app.whenReady()
    const win = new BrowserWindow({
      show: false, width: 600, height: 400,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, offscreen: true },
    })
    try {
      const css = readFileSync(resolve(root, "workspace-frontend/dist/runtime.public.css"), "utf8")
      const js = readFileSync(resolve(root, "package/chat-ui-react/dist/presentation/chat_container/scrollbar_input.js"), "utf8")
      const html = '<!doctype html><style>' + css + '</style>' +
        '<div class="hh-chat-container" style="width:420px;height:320px">' +
        '<div class="chat-transcript-region" style="height:240px;flex:none">' +
        '<div class="chat-transcript" tabindex="0" data-scrollable="true"><div style="height:1400px"></div></div>' +
        '<div class="chat-transcript-scrollbar"></div></div></div>' +
        '<script type="module">' + js + '\n' +
        'const v=document.querySelector(".chat-transcript"), s=document.querySelector(".chat-transcript-scrollbar");' +
        'attachScrollbarInput(v,s,()=>({clientHeight:v.clientHeight,scrollHeight:v.scrollHeight,maximum:v.scrollHeight-v.clientHeight}),()=>{});' +
        'window.inspectScrollbar=()=>({color:getComputedStyle(v).scrollbarColor,outline:getComputedStyle(v).outlineStyle,' +
        'focused:document.activeElement===v,focusVisible:v.matches(":focus-visible"),hover:s.matches(":hover"),dragging:s.dataset.dragging??null,width:v.clientWidth,top:v.scrollTop,' +
        'point:{x:Math.floor(s.getBoundingClientRect().right-4),y:Math.floor(s.getBoundingClientRect().top+12)}});</script>'
      await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
      const read = () => win.webContents.executeJavaScript("window.inspectScrollbar()")
      const cdp = win.webContents.debugger
      cdp.attach("1.3")
      const mouse = (type, point, button = "none", buttons = 0) =>
        cdp.sendCommand("Input.dispatchMouseEvent", { type, ...point, button, buttons, clickCount: button === "left" ? 1 : 0 })
      const outside = { x: 50, y: 60 }
      await mouse("mouseMoved", outside)
      const initial = await read()
      const verify = (state, opacity) => {
        assert.ok(state.color.startsWith("rgba(255, 255, 255, " + opacity + ")"), JSON.stringify(state))
        assert.equal(state.width, initial.width)
      }
      verify(initial, "0.16")
      await mouse("mouseMoved", initial.point)
      verify(await read(), "0.28")
      await mouse("mousePressed", initial.point, "left", 1)
      const pressed = await read()
      verify(pressed, "0.36")
      assert.equal(pressed.dragging, "true")
      assert.equal(pressed.focused, true)
      assert.equal(pressed.outline, "none")
      await mouse("mouseMoved", outside, "left", 1)
      const dragged = await read()
      verify(dragged, "0.36")
      assert.ok(dragged.top > pressed.top, JSON.stringify({ pressed, dragged }))
      await mouse("mouseReleased", outside, "left")
      await mouse("mouseMoved", outside)
      const released = await read()
      verify(released, "0.16")
      assert.equal(released.dragging, null)
      assert.equal(released.outline, "none")
      await cdp.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 })
      await cdp.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 })
      const keyboard = await read()
      verify(keyboard, "0.28")
      assert.equal(keyboard.focused, true)
      assert.equal(keyboard.outline, "none")
      console.log("PASS: Chromium scrollbar idle/hover/pressed/released; no focus outline or width change")
    } finally {
      if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach()
      win.destroy()
    }
  }
  run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
}
