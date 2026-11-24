/* Real Electron guest + built Chat Workspace React renderer. The backend
 * receipts are controlled in-memory fixtures; no user database or provider. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { createServer } = require("node:http")
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs")
const { resolve, extname } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 40000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { app, BrowserWindow, ipcMain } = require("electron")
const { buildSync } = require("esbuild")
app.disableHardwareAcceleration()
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const pass = value => ({ value, error: null })
const fail = (cause, operation) => ({ value: null, error: {
  source: "fixture", operation, type: "state_error",
  message: String(cause?.message ?? cause), data: [], causes: [],
} })
async function run() {
  const temp = resolve(root, "host/desktop/.local/first-send-native-promotion")
  mkdirSync(temp, { recursive: true })
  app.setPath("userData", resolve(temp, "profile"))
  const bundle = (source, output) => buildSync({
    entryPoints: [resolve(root, source)], outfile: resolve(temp, output),
    platform: "node", format: "cjs", bundle: true, external: ["electron"],
  })
  bundle("host/desktop/src/chat_surface_native.owner.ts", "native.cjs")
  bundle("host/desktop/src/chat_surface_preload.public.ts", "chat_surface_preload.cjs")
  bundle("package/desktop_protocol/src/protocol.public.ts", "protocol.cjs")
  const { registerChatSurfaceNativeOwner } = require(resolve(temp, "native.cjs"))
  const { error, object, isChatUIProps, isChatUIAction } = require(resolve(temp, "protocol.cjs"))
  writeFileSync(resolve(temp, "parent.cjs"),
    'const{contextBridge,ipcRenderer}=require("electron");const promotions=[];' +
    'ipcRenderer.on("desktop:chat-surface-promoted",(_,v)=>promotions.push(v));' +
    'contextBridge.exposeInMainWorld("fixture",{invoke:(...a)=>ipcRenderer.invoke(...a),promotions:()=>promotions});')
  const conversation = { id: "first-conversation", title: "First", repositoryPath: temp }
  const model = { model_id: "fixture", name: "Fixture", extension_id: "fixture",
    context_limit: 8192, reasoning_efforts: [] }
  const sendGate = deferred(), openGate = deferred()
  const requests = []
  let firstInput, created = false
  const rows = () => firstInput ? [
    { type: "user", id: firstInput.id, inputId: firstInput.id, content: firstInput.text,
      timestampMs: 123 },
    { type: "reply", id: "reply-first", content: "Authoritative first reply" },
  ] : []
  async function request(input) {
    requests.push(input)
    switch (input.method) {
      case "bootstrap": return { conversations: created ? [conversation] : [],
        repositoryPaths: [temp], selectedId: "", newChatRepositoryPath: temp,
        models: [model], activeModelId: model.model_id, activeSends: [],
        accessOptions: [{ id: "none", filesystem_access: "read_write", network_access: "none" }],
        pendingWorkspaceAccess: [], pendingExtensionDeploy: [] }
      case "create": created = true; return conversation
      case "send": firstInput ??= input.input; await sendGate.promise
        return { accepted: true, sendId: input.input.id }
      case "open": await openGate.promise; return { model_id: model.model_id }
      case "resync": return { conversationId: input.conversationId, viewId: input.viewId,
        atTail: true, rows: rows(), activities: [], status: "", conversations: [conversation],
        hasOlder: false, hasNewer: false }
      case "get_access": return "none"
      case "get_filesystem_mode": return "workspace_rw_deny"
      case "get_host_loopback": return false
      case "mcp_list": return { revision: 0, servers: [] }
      case "get_read_only_folders": case "draft_queue_list": case "activity_snapshot":
      case "workspace_access_pending": case "extension_deploy_pending":
      case "terminal_unsandboxed_pending": return []
      default: return true
    }
  }
  const assets = resolve(root, "plugins/chat-workspace/dist/desktop")
  const streams = new Set()
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    if (path === "/parent.html") return res.end("<html><body>Host</body></html>")
    if (path === "/chat/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": ready\n\n")
      streams.add(res); res.on("close", () => streams.delete(res)); return
    }
    if (path === "/chat/api" || path === "/chat/fonts") {
      const chunks = []; for await (const chunk of req) chunks.push(chunk)
      const value = path.endsWith("/fonts") ? [] : await request(JSON.parse(Buffer.concat(chunks)).request)
      res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(pass(value)))
    }
    try {
      const file = resolve(assets, path.slice("/chat/".length))
      if (!file.startsWith(assets + require("node:path").sep)) throw Error("Invalid asset")
      const mime = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
        ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" }
      res.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream" })
      res.end(readFileSync(file))
    } catch { if (!res.headersSent) res.writeHead(404); res.end() }
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const base = "http://127.0.0.1:" + server.address().port
  await app.whenReady()
  const parent = new BrowserWindow({ show: false, width: 1024, height: 720,
    webPreferences: { preload: resolve(temp, "parent.cjs"), contextIsolation: true, sandbox: true } })
  const owner = registerChatSurfaceNativeOwner({ window: parent, url: () => base + "/chat/index.html",
    protocol: { error, object, isChatUIProps, isChatUIAction }, resultError: fail,
    assertParentSender(event) { assert.equal(event.sender, parent.webContents) } })
  ipcMain.handle("desktop:chat-request", async (event, input) => {
    owner.assertChatSender(event)
    const result = pass(await request(input))
    owner.recordDraftRequest(event, input, result)
    return result
  })
  const invoke = (channel, ...args) => parent.webContents.executeJavaScript(
    `window.fixture.invoke(${JSON.stringify(channel)},...${JSON.stringify(args)})`)
  try {
    parent.setPosition(-1800, -1800); parent.showInactive()
    await parent.loadURL(base + "/parent.html")
    const descriptor = { surfaceId: "first-native-surface", slotId: "first-slot",
      kind: "primary", conversationId: "", draftRepositoryPath: temp }
    assert.equal((await invoke("desktop:chat-surface-open", descriptor)).error, null)
    const view = parent.contentView.children.find(child => child.webContents)
    const guest = view.webContents
    guest.on("console-message", details => { if (details.level === "error" || details.level > 1)
      console.log("GUEST", String(details.message).slice(0, 500)) })
    assert.equal((await invoke("desktop:chat-surface-geometry", descriptor.surfaceId,
      { x: 8, y: 8, width: 1000, height: 650, visible: true })).error, null)
    assert.equal((await invoke("desktop:chat-surface-await-ready", descriptor.surfaceId)).error, null)
    // Observe DOM commits rather than waiting a fixed interval or inspecting
    // React internals. Capture the real transcript/composer/user row nodes.
    const waitFor = expression => guest.executeJavaScript(`new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{observer.disconnect();reject(Error("DOM condition timed out: "+${JSON.stringify(expression)}))},10000);
      const check=()=>{if(${expression}){clearTimeout(timer);observer.disconnect();resolve(true)}};
      const observer=new MutationObserver(check);observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true});check();
    })`)
    await waitFor('document.querySelector("textarea") && document.querySelector(".chat-composer__send")')
    await guest.executeJavaScript(`(()=>{
      window.firstContainer=document.querySelector(".hh-chat-container");
      window.firstTranscript=document.querySelector(".chat-transcript");
      window.firstComposer=document.querySelector("textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(window.firstComposer,"First message");
      window.firstComposer.dispatchEvent(new Event("input",{bubbles:true}));
    })()`)
    await waitFor('!document.querySelector(".chat-composer__send").disabled')
    await guest.executeJavaScript('document.querySelector(".chat-composer__send").click()')
    await waitFor('document.querySelector(".transcript-row--user")')
    await guest.executeJavaScript('window.firstUser=document.querySelector(".transcript-row--user")')
    const pid = guest.getOSProcessId()
    sendGate.resolve()
    await waitFor('document.querySelector(".hh-chat-container").dataset.conversationId==="first-conversation"')
    const identity = `window.firstContainer===document.querySelector(".hh-chat-container") &&
      window.firstTranscript===document.querySelector(".chat-transcript") &&
      window.firstComposer===document.querySelector("textarea") &&
      window.firstUser===document.querySelector(".transcript-row--user")`
    assert.equal(await guest.executeJavaScript(identity), true, "First Send must not remount the real React viewport")
    openGate.resolve()
    await waitFor('document.querySelector(".chat-transcript")?.textContent.includes("Authoritative first reply")')
    assert.equal(await guest.executeJavaScript(identity), true, "Authoritative history must keep the mounted user and composer")
    assert.equal(await guest.executeJavaScript('document.querySelectorAll(".transcript-row--user").length'), 1)
    assert.equal(guest.getOSProcessId(), pid)
    assert.deepEqual(await parent.webContents.executeJavaScript("window.fixture.promotions()"),
      [{ surfaceId: descriptor.surfaceId, conversationId: conversation.id }])
    assert.equal(requests.filter(input => input.method === "create").length, 1)
    assert.equal(requests.filter(input => input.method === "send").length, 1)
    assert.equal((await invoke("desktop:chat-surface-close", descriptor.surfaceId)).error, null)
    console.log("PASS real React first Send: same native process, ChatContainer, transcript, composer and user row through promotion and authoritative history")
  } finally {
    sendGate.resolve(); openGate.resolve()
    owner.destroy(); ipcMain.removeHandler("desktop:chat-request"); parent.destroy()
    for (const stream of streams) stream.end()
    await new Promise(done => server.close(done))
  }
}
void run().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
