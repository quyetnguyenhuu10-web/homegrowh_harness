/* Real Electron regression: opening the updater must NEVER hide, snapshot or
 * remount the existing primary/Right Panel WebContentsViews. A transparent
 * child BrowserWindow owns the overlay and remains above those live views. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { mkdirSync, writeFileSync } = require("node:fs")
const { resolve } = require("node:path")

const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 40000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}

const { buildSync } = require("esbuild")
const { app, BrowserWindow, WebContentsView } = require("electron")
app.disableHardwareAcceleration()

const pause = ms => new Promise(done => setTimeout(done, ms))
async function until(fn, label) {
  for (let i = 0; i < 90; i++) {
    const value = await fn()
    if (value) return value
    await pause(40)
  }
  throw Error("Timed out waiting for " + label)
}
async function run() {
  const temp = resolve(root, "host/desktop/.local/update-native-test")
  mkdirSync(temp, { recursive: true })
  const compile = (source, output, loader) => buildSync({
    entryPoints: [resolve(root, "host/desktop/src/" + source)],
    platform: "node", format: "cjs", bundle: true, external: ["electron"],
    ...(loader ? { loader } : {}), outfile: resolve(temp, output),
  })
  compile("desktop_update_native.owner.ts", "desktop_update_native.owner.cjs",
    { ".css": "text" })
  compile("desktop_update_overlay_preload.public.ts", "desktop_update_overlay_preload.cjs")
  writeFileSync(resolve(temp, "parent_preload.cjs"), `
    const { contextBridge, ipcRenderer } = require("electron")
    const actions = []
    ipcRenderer.on("desktop:update-overlay-action", (_event, action) => {
      actions.push(action)
      if (action === "close")
        void ipcRenderer.invoke("desktop:update-native-overlay", { open:false, html:"" })
    })
    contextBridge.exposeInMainWorld("testUpdate", {
      invoke: (name, data) => ipcRenderer.invoke(name, data),
      actions: () => actions.slice(),
    })
  `)
  const { registerDesktopUpdateNativeOwner } =
    require(resolve(temp, "desktop_update_native.owner.cjs"))
  await app.whenReady()
  const parent = new BrowserWindow({
    width: 1160, height: 760, show: false,
    webPreferences: {
      preload: resolve(temp, "parent_preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  let owner, guest
  try {
    parent.setPosition(-1700, -1700)
    parent.show()
    await parent.loadURL("data:text/html,<body>Host content</body>")
    guest = new WebContentsView({
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false },
    })
    parent.contentView.addChildView(guest)
    guest.setBounds({ x: 240, y: 80, width: 800, height: 610 })
    guest.setVisible(true)
    await guest.webContents.loadURL("data:text/html,<body><div id='chat'>Live chat 1</div></body>")
    owner = registerDesktopUpdateNativeOwner({
      window: parent,
      assertParentSender(event) {
        if (event.sender !== parent.webContents
          || event.senderFrame !== parent.webContents.mainFrame)
          throw Error("Unexpected update IPC sender")
      },
      resultError(cause, operation) {
        return { value: null, error: { source:"test", operation,
          type:"dependency_error", message:String(cause?.message ?? cause),
          data:[], causes:[] } }
      },
    })
    const invoke = value => parent.webContents.executeJavaScript(
      `window.testUpdate.invoke("desktop:update-native-overlay", ${JSON.stringify(value)})`)
    const modalHtml = `<div class="hh-host-update-card">
      <div class="hh-host-update-title"><span>Cập nhật Homegrowth Harness</span>
        <button type="button" id="hh-host-update-close">×</button></div>
      <p id="hh-host-update-message">Kiểm tra cập nhật</p>
      <button type="button" id="hh-host-update-action">Kiểm tra lại</button>
    </div>`
    const response = await invoke({ open: true, html: modalHtml })
    assert.equal(response.error, null, JSON.stringify(response.error))
    const modal = await until(() => BrowserWindow.getAllWindows().find(win =>
      win !== parent && win.getParentWindow() === parent && win.isVisible()),
    "native update overlay above live guest")
    assert.equal(guest.getVisible(), true,
      "Native chat must remain visible while update modal is open")
    assert.equal(await guest.webContents.executeJavaScript(
      "document.getElementById('chat').textContent"), "Live chat 1")
    assert.equal(await modal.webContents.executeJavaScript(
      "document.getElementById('hh-host-update-message').textContent"), "Kiểm tra cập nhật")
    assert.equal(modal.isModal(), true)
    assert.equal(await modal.webContents.executeJavaScript(
      "getComputedStyle(document.body).backgroundColor"), "rgba(0, 0, 0, 0)")
    // A live renderer update must continue while the native modal is open.
    await guest.webContents.executeJavaScript(
      "document.getElementById('chat').textContent = 'Live chat 2'")
    assert.equal(await guest.webContents.executeJavaScript(
      "document.getElementById('chat').textContent"), "Live chat 2")
    await modal.webContents.executeJavaScript(
      "document.getElementById('hh-host-update-close').click()")
    await until(() => modal.isDestroyed(), "update modal close")
    assert.equal(guest.getVisible(), true)
    assert.equal(await guest.webContents.executeJavaScript(
      "document.getElementById('chat').textContent"), "Live chat 2")
    console.log("Native update overlay: live WebContentsView retained across open/close PASS")
  } finally {
    owner?.destroy()
    if (guest) {
      try { parent.contentView.removeChildView(guest) } catch {}
      if (!guest.webContents.isDestroyed()) guest.webContents.close()
    }
    if (!parent.isDestroyed()) parent.destroy()
    app.quit()
  }
}
run().then(() => process.exit(0)).catch(error => {
  console.error(error)
  process.exit(1)
})
