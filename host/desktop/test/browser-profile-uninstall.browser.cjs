/* Real Electron check: Host uninstall does not manage Browser's persistent data. */
const assert = require("node:assert/strict")
const { mkdtempSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join, resolve } = require("node:path")
const { pathToFileURL } = require("node:url")
const { createServer } = require("node:http")
const { spawnSync } = require("node:child_process")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require("electron"), [__filename],
    { cwd: root, env, windowsHide: true, encoding: "utf8", timeout: 45000 })
  if (child.error) console.error(child.error)
  if (child.stdout) process.stdout.write(child.stdout)
  if (child.stderr) process.stderr.write(child.stderr)
  if (child.status !== 0 || !child.stdout?.includes("PASS Electron: Browser uninstall preserves"))
    process.exit(child.status || 1)
  process.exit(0)
}

const { app, BrowserWindow, session } = require("electron")
const profile = mkdtempSync(join(tmpdir(), "hh-browser-uninstall-"))
app.setPath("userData", profile)
app.commandLine.appendSwitch("disable-gpu")
app.on("quit", () => {
  try { rmSync(profile, { recursive: true, force: true }) }
  catch { /* Windows may still be releasing Chromium file handles. */ }
})
// Destroying the test guest must not make Electron auto-quit before storage
// deletion and the subsequent verification against a new guest.
app.on("window-all-closed", () => {})
async function run() {
  await app.whenReady()
  const { createProcessBuffer } = await import(pathToFileURL(join(root, "package/plugin/runtime/process_buffer.mjs")).href)
  const browser = createProcessBuffer(pathToFileURL(join(root, "host/desktop/runtime/managed_worker.mjs")), {
    args: [join(root, "plugins/browser/plugin.json"), "serial"],
    executable: process.execPath, electron: true,
  })
  let win
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" })
    response.end("<!doctype html><html><body>Browser profile test</body></html>")
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  try {
    const origin = `http://127.0.0.1:${server.address().port}/`
    const browsing = session.fromPartition("persist:hh-browser")
    assert.equal(browsing.isPersistent(), true)
    const another = session.fromPartition("persist:another-extension")
    await browsing.cookies.set({ url: origin, name: "browser-cookie", value: "private" })
    await another.cookies.set({ url: origin, name: "other-cookie", value: "preserved" })
    win = new BrowserWindow({ show: false, webPreferences: {
      partition: "persist:hh-browser", sandbox: true, nodeIntegration: false,
    } })
    await win.loadURL(origin)
    await win.webContents.executeJavaScript('localStorage.setItem("browser-local", "private")')
    assert.equal(await win.webContents.executeJavaScript('localStorage.getItem("browser-local")'), "private")
    win.destroy(); win = null
    const result = await browser.invoke({ api: 5, input: {} })
    assert.equal(result.error, null)
    const receipt = result.value
    assert.equal(receipt.uninstalled, true)
    assert.deepEqual(receipt, { uninstalled: true, message: "Đã gỡ Browser" })
    assert.equal((await browsing.cookies.get({ name: "browser-cookie" }))[0]?.value, "private")
    assert.equal((await another.cookies.get({ name: "other-cookie" }))[0]?.value, "preserved")
    win = new BrowserWindow({ show: false, webPreferences: {
      partition: "persist:hh-browser", sandbox: true, nodeIntegration: false,
    } })
    await win.loadURL(origin)
    assert.equal(await win.webContents.executeJavaScript('localStorage.getItem("browser-local")'), "private")
    console.log("PASS Electron: Browser uninstall preserves persistent webview data; no Host cleanup")
  } finally {
    win?.destroy()
    await browser.close()
    await new Promise(done => server.close(done))
  }
}
void run().then(() => {
  app.quit()
}, cause => {
  console.error(cause)
  app.exit(1)
})
