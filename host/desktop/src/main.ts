import { app, BrowserWindow, clipboard, dialog, ipcMain, net, protocol } from "electron"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs"
import { normalize_error, is_hh_error } from "@hh/error-contract"
import { HubChannel } from "../../../lib/message_hub/ts/hub-channel.js"
import { readConfig } from "./backend/config.js"
import { decodeWire, encodeWire, error, HOST_ADDRESS, UI_ADDRESS, isRequest, object, type DesktopRequest, type Result } from "./protocol.js"
import { verifyStreamingWindow, verifyClipboardWindow } from "../test/electron_stream.js"
import { verifyTerminalWindow } from "../test/electron_terminal.js"

protocol.registerSchemesAsPrivileged([{ scheme: "hh-desktop", privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const root = resolve(__dirname, "../../..")
const argument = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1] }
const smoke = process.argv.includes("--smoke") || process.argv.includes("--smoke-stream") || process.argv.includes("--smoke-clipboard") || process.argv.includes("--smoke-terminal")
const profile = resolve(argument("--profile") ?? resolve(root, "host/desktop/.local/profile"))
mkdirSync(profile, { recursive: true })
app.setPath("userData", profile)
let window: BrowserWindow | null = null
let closeTransport: (() => Promise<void>) | undefined
let quitting = false
let exitCode = 0

async function run() {
  const config = await readConfig({ root, workspace: argument("--workspace"), conversationId: argument("--conversation"),
    runtimePath: argument("--runtime-config"), databaseRoot: argument("--db-root") })
  // Like CLI launching the TUI entry, Electron loads an independently built
  // UI runtime. No plugin implementation or renderer type is imported here.
  const assets = resolve(root, "plugins/ui/dist/desktop")
  protocol.handle("hh-desktop", request => {
    const url = new URL(request.url)
    const file = resolve(assets, `.${decodeURIComponent(url.pathname)}`)
    if (url.hostname !== "app" || !file.startsWith(assets + sep)) return new Response("Not found", { status: 404 })
    return net.fetch(pathToFileURL(file).href)
  })
  window = new BrowserWindow({ title: "Homegrowh Desktop", icon: resolve(root, "host/desktop/homegrowth_harness.ico"),
    width: 1320, height: 860, minWidth: 800, minHeight: 560,
    backgroundColor: "#101010", show: false,
    webPreferences: { preload: resolve(__dirname, "preload.cjs"), nodeIntegration: false, contextIsolation: true, sandbox: true } })
  // Do not show an empty Electron surface while the Hub/backend and HTML page initialize.
  window.once("ready-to-show", () => {
    if (!smoke && !process.argv.includes("--hidden") && window && !window.isDestroyed()) window.show()
  })
  const contents = window.webContents
  const rendererErrors: string[] = []
  contents.on("console-message", event => { if (event.message.includes("Error")) rendererErrors.push(event.message) })
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", event => event.preventDefault())
  contents.session.setPermissionRequestHandler((_sender, _permission, callback) => callback(false))
  window.setMenu(null)
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\hh-desktop-${randomUUID()}` : `/tmp/hh-desktop-${randomUUID()}.sock`
  const hub = await HubChannel.own(endpoint, config.nativeExecutable)
  closeTransport = async () => { hub.close() }
  const handle = await hub.register(UI_ADDRESS)
  type Waiter = { resolve(result: Result): void; reject(cause: unknown): void }
  const pending = new Map<string, Waiter>()
  const recordError = (packet: unknown) => {
    try { appendFileSync(resolve(profile, "errors.jsonl"), `${JSON.stringify(packet)}\n`) }
    catch (cause) { process.stderr.write(`${JSON.stringify(normalize_error(cause, { source: "desktop", operation: "error_log" }))}\n`) }
  }
  let resolveBoot!: (result: Result) => void
  const boot = new Promise<Result>(done => { resolveBoot = done })
  pending.set("boot", { resolve: resolveBoot, reject: cause => resolveBoot({ value: null, error: normalize_error(cause,
    { source: "desktop", operation: "bootstrap" }) }) })
  let stopped = false
  const failPending = (cause: unknown) => { for (const waiter of pending.values()) waiter.reject(cause); pending.clear() }
  const reader = (async () => {
    for (;;) {
      if (stopped) return
      const packet = await hub.receive(handle)
      if (packet.kind === "receipt") {
        if (packet.status !== "accepted" && packet.status !== "delivered") failPending(error("delivery", "Host delivery failed", [packet.status]))
        continue
      }
      const value = decodeWire(packet.payload)
      if (!object(value) || value.version !== 1) throw error("receive", "Invalid Desktop response")
      if (typeof value.id === "string" && object(value.result)) {
        const result = value.result
        if (!("value" in result) || !(result.error === null || result.value === null && is_hh_error(result.error)))
          throw error("receive", "Invalid Desktop Result envelope")
        const waiter = pending.get(value.id)
        if (result.error !== null) recordError({ type: "request_error", requestId: value.id, error: result.error })
        if (waiter) { pending.delete(value.id); waiter.resolve(result.error === null
          ? { value: result.value, error: null } : { value: null, error: result.error }) }
      } else if (object(value.event) && typeof value.event.type === "string" && !contents.isDestroyed()) {
        if (value.event.type === "error") recordError(value.event)
        contents.send("desktop:event", value.event)
      }
    }
  })().catch(cause => { if (!stopped) failPending(cause) })
  const child = spawn(process.env.HH_DESKTOP_BUN ?? "bun", [resolve(root, "host/desktop/src/backend/main.ts")], {
    cwd: root, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env,
      HH_DESKTOP_ROOT: root, HH_DESKTOP_HUB_ENDPOINT: endpoint, HH_DESKTOP_HUB_EXECUTABLE: config.nativeExecutable,
      HH_DESKTOP_WORKSPACE: config.workspace, HH_DESKTOP_CONVERSATION: config.conversationId,
      HH_DESKTOP_RUNTIME: config.runtimePath, HH_DESKTOP_DATABASE_ROOT: config.databaseRoot },
  })
  let diagnostics = ""
  child.stderr?.on("data", (bytes: Buffer) => { diagnostics = (diagnostics + bytes.toString()).slice(-32768) })
  const exited = new Promise<void>((done) => {
    child.once("error", cause => { failPending(cause); done() })
    child.once("close", (code, signal) => {
      if (!stopped) failPending(error("backend_exit", "Desktop backend exited", [{ code, signal, diagnostics }]))
      done()
    })
  })
  const request = async (input: DesktopRequest): Promise<Result> => {
    const ready = await boot
    if (ready.error) return ready
    const id = randomUUID()
    const reply = new Promise<Result>((done, reject) => { pending.set(id, { resolve: done, reject }) })
    try { await hub.send(HOST_ADDRESS, encodeWire({ version: 1, id, request: input }), UI_ADDRESS) }
    catch (cause) { pending.delete(id); return { value: null, error: normalize_error(cause, { source: "desktop", operation: "send" }) } }
    return reply
  }
  closeTransport = async () => {
    try {
      const result = await request({ method: "shutdown" })
      await exited
      if (result.error) throw result.error
    } finally { stopped = true; hub.close(); await reader }
  }
  const validateSender = (event: Electron.IpcMainInvokeEvent) => {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame
      || event.senderFrame.url !== "hh-desktop://app/index.html") throw error("ipc", "Unknown renderer sender")
  }
  ipcMain.handle("desktop:request", async (event, input: unknown): Promise<Result> => {
    try { validateSender(event); if (!isRequest(input) || input.method === "shutdown") throw error("ipc", "Invalid UI request"); return await request(input) }
    catch (cause) { return { value: null, error: normalize_error(cause, { source: "desktop", operation: "ipc" }) } }
  })
  ipcMain.handle("desktop:choose-repository", async event => {
    validateSender(event)
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"], title: "Chọn thư mục dự án" })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  ipcMain.handle("desktop:copy-text", (event, text: unknown): Result<true> => {
    try {
      validateSender(event)
      if (typeof text !== "string" || text.length > 16 * 1024 * 1024) throw error("clipboard", "Invalid clipboard text")
      clipboard.writeText(text)
      return { value: true, error: null }
    } catch (cause) { return { value: null, error: normalize_error(cause, { source: "desktop", operation: "clipboard" }) } }
  })
  window.on("close", event => { if (!quitting) { event.preventDefault(); app.quit() } })
  await window.loadURL("hh-desktop://app/index.html")
  if (smoke) {
    const ready = await boot
    if (ready.error) throw ready.error
    // Wait for real React mount and the initial history request through Hub.
    for (let attempt = 0; attempt < 100; attempt++) {
      const check: unknown = await contents.executeJavaScript("({ready: document.documentElement.dataset.desktopReady === 'true', navigation: !!document.querySelector('.left-panel'), chat: !!document.querySelector('.hh-chat-container'), nodeDisabled: typeof require === 'undefined'})")
      if (object(check) && check.ready === true && check.navigation === true && check.chat === true && check.nodeDisabled === true) {
        writeFileSync(resolve(root, ".verify-audit/desktop-smoke.png"), (await contents.capturePage()).toPNG())
        process.stdout.write(`${JSON.stringify({ smoke: check })}\n`)
        if (process.argv.includes("--smoke-clipboard")) process.stdout.write(`${JSON.stringify(await verifyClipboardWindow(contents))}\n`)
        if (process.argv.includes("--smoke-terminal")) {
          const control = process.env.HH_DESKTOP_FIXTURE_CONTROL
          if (!control) throw error("terminal_smoke", "Fixture control endpoint is missing")
          process.stdout.write(`${JSON.stringify({ terminal: await verifyTerminalWindow(contents, control) })}\n`)
        }
        if (process.argv.includes("--smoke-stream")) {
          const control = process.env.HH_DESKTOP_FIXTURE_CONTROL
          if (!control) throw error("smoke", "Fixture control endpoint is missing")
          const streaming = await verifyStreamingWindow(contents, control)
          process.stdout.write(`${JSON.stringify({ streaming })}\n`)
        }
        app.quit(); return
      }
      await new Promise<void>(done => setTimeout(done, 100))
    }
    const body: unknown = await contents.executeJavaScript("document.body.innerText.slice(0, 1500)")
    throw error("smoke", "Renderer did not finish bootstrap", [{ diagnostics, rendererErrors, body }])
  }
}
app.on("before-quit", event => {
  if (quitting) return
  event.preventDefault(); quitting = true
  void (async () => {
    try { await closeTransport?.() }
    catch (cause) { exitCode = 1; process.stderr.write(`${JSON.stringify(normalize_error(cause, { source: "desktop", operation: "shutdown" }))}\n`) }
    finally { app.exit(exitCode) }
  })()
})
void app.whenReady().then(run).catch(cause => {
  process.stderr.write(`${JSON.stringify(normalize_error(cause, { source: "desktop", operation: "main" }))}\n`)
  exitCode = 1; app.quit()
})
