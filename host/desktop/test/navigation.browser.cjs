/* Run after the UI build: node host/desktop/test/navigation.browser.cjs.
 * Exercises the real Desktop renderer with an isolated, synthetic wire peer.
 * No native Session, model request or user database is opened.
 */
const { mkdtempSync, mkdirSync, writeFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 60000,
  })
  if (child.error) console.error(child.error)
  process.exit(child.status ?? 1)
}

const { app, BrowserWindow, ipcMain } = require("electron")
const audit = join(root, ".verify-audit")
mkdirSync(audit, { recursive: true })
const artifacts = mkdtempSync(join(audit, "desktop-navigation-"))
app.setPath("userData", join(artifacts, "profile"))
app.commandLine.appendSwitch("disable-gpu")
const preload = join(artifacts, "preload.cjs")
writeFileSync(preload, `const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("desktop",{
  request:request=>ipcRenderer.invoke("fixture:request",request),
  subscribe:listener=>{const receive=(_event,value)=>listener(value);ipcRenderer.on("fixture:event",receive);
    return ()=>ipcRenderer.removeListener("fixture:event",receive)},
  chooseRepository:async()=>null,copyText:async()=>({value:true,error:null})
});`)

async function verifyNavigation() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1100, height: 760, show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true } })
  const contents = win.webContents
  const rendererErrors = []
  contents.on("console-message", event => { if (event.level >= 2) rendererErrors.push(event.message) })
  contents.on("preload-error", (_event, _path, cause) => rendererErrors.push(cause.message))
  const catalog = [
    ...Array.from({ length: 30 }, (_, i) => ({ id: `chat-${i}`, repositoryPath: "D:/fixture", title: `Existing Chat ${i}` })),
    ...Array.from({ length: 8 }, (_, i) => ({ id: `other-${i}`, repositoryPath: "D:/other", title: `Other Chat ${i}` })),
  ]
  const histories = new Map()
  const requests = []
  let selectedId = "chat-0", creations = 0
  const emit = event => contents.send("fixture:event", event)
  const emitCatalog = () => emit({ type: "catalog", conversations: catalog })
  const until = async expression => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await contents.executeJavaScript(expression)) return
      await new Promise(done => setTimeout(done, 30))
    }
    const state = await contents.executeJavaScript("({body:document.body.innerText.slice(-800),bridge:typeof window.desktop,ready:document.documentElement.dataset.desktopReady})")
    throw Error(`Navigation assertion timed out: ${expression}\n${JSON.stringify({state,rendererErrors,requests})}`)
  }
  const settle = () => contents.executeJavaScript("new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))")
  const visible = `(() => {
    const row=document.querySelector('.left-panel__nav .left-panel__conversation.is-active');
    if(!row)return false;
    const r=row.getBoundingClientRect(),list=row.closest('.left-panel__project-conversation-list'),nav=row.closest('.left-panel__nav');
    return [list,nav].every(node=>{const b=node.getBoundingClientRect();return r.top>=b.top-1&&r.bottom<=b.bottom+1});
  })()`
  ipcMain.handle("fixture:request", (_event, request) => {
    requests.push(request)
    if (request.method === "bootstrap") return { error: null, value: {
      conversations: catalog, selectedId, activeSends: [], activeModelId: "fixture",
      models: [{ model_id: "fixture", provider: "fixture", name: "Fixture", context_limit: 10000, reasoning_efforts: [] }],
      accessOptions: [{ id: "none", filesystem_access: "read_write", network_access: "none" }],
    } }
    if (request.method === "create") {
      const owner = { id: `created-${++creations}`, repositoryPath: request.repositoryPath, title: "Cuộc trò chuyện mới" }
      catalog.push(owner)
      // Cover both catalog-before-selection and selection-before-catalog.
      if (creations % 2) emitCatalog()
      else setTimeout(emitCatalog, 50)
      return { error: null, value: owner }
    }
    if (request.method === "open") {
      selectedId = request.conversationId
      emit({ type: "render", conversationId: selectedId, viewId: request.viewId,
        change: { type: "batch", mutations: [{ type: "clear" },
          { type: "append", items: histories.get(selectedId) ?? [] }] } })
      return { error: null, value: true }
    }
    if (request.method === "send") {
      const input = request.input
      const owner = catalog.find(item => item.id === input.conversationId)
      const rows = [{ type: "user", id: input.id, inputId: input.id, content: input.text }]
      histories.set(owner.id, rows)
      emit({ type: "activity", activity: { conversationId: owner.id, sendId: input.id, status: "running" } })
      setTimeout(() => {
        owner.title = input.text
        emitCatalog()
        emit({ type: "activity", activity: { conversationId: owner.id, sendId: input.id, status: "completed" } })
      }, 100)
      return { error: null, value: { accepted: true, sendId: input.id } }
    }
    throw Error(`Unexpected fixture request: ${request.method}`)
  })
  try {
    await win.loadFile(join(root, "plugins/chat-workspace/dist/desktop/index.html"))
    await until("document.documentElement.dataset.desktopReady==='true'")
    await contents.executeJavaScript("document.querySelector('.left-panel__conversation-menu-button').click()")
    await until("document.querySelectorAll('.left-panel__conversation-list button').length===38")
    await contents.executeJavaScript("document.querySelector('.left-panel__conversation-new-button').click()")
    await until("document.querySelector('.hh-chat-container')?.dataset.conversationId==='created-1'")
    await until(visible)
    await contents.executeJavaScript("window.__createdNavigationRow=document.querySelector('.left-panel__nav .left-panel__conversation.is-active');document.querySelector('textarea').focus()")
    await contents.insertText("Navigation send succeeded")
    await until("!document.querySelector('[aria-label=\"Send message\"]').disabled")
    await contents.executeJavaScript("document.querySelector('[aria-label=\"Send message\"]').click()")
    await until("document.querySelector('.left-panel__nav .left-panel__conversation.is-active')?.title==='Navigation send succeeded' && !document.querySelector('.left-panel__activity-spinner')")
    if (!await contents.executeJavaScript("document.querySelector('.left-panel__nav .left-panel__conversation.is-active')===window.__createdNavigationRow"))
      throw Error("Catalog rename replaced the selected navigation DOM row")

    await contents.executeJavaScript("document.querySelector('.left-panel__nav .left-panel__conversation.is-active').closest('.left-panel__project-conversation-list').scrollTop=0")
    emitCatalog()
    emit({ type: "activity", activity: { conversationId: "chat-0", sendId: "background", status: "running" } })
    await settle()
    if (!await contents.executeJavaScript("document.querySelector('.left-panel__nav .left-panel__conversation.is-active').closest('.left-panel__project-conversation-list').scrollTop===0"))
      throw Error("Catalog/activity refresh stole the user's manual navigation scroll")

    await new Promise(done => { contents.once("did-finish-load", done); contents.reload() })
    await until("document.documentElement.dataset.desktopReady==='true' && document.querySelector('.transcript-row--user')?.innerText.includes('Navigation send succeeded')")
    await until(visible)
    const restoredCount = await contents.executeJavaScript("document.querySelectorAll('.left-panel__nav [title=\"Navigation send succeeded\"]').length")
    if (restoredCount !== 1) throw Error("Reload lost or duplicated the restored conversation")

    await contents.executeJavaScript("document.querySelector('textarea').focus()")
    contents.sendInputEvent({ type: "mouseMove", x: 1000, y: 60 })
    await settle()
    const idleColor = await contents.executeJavaScript("getComputedStyle(document.querySelector('.left-panel__project-conversation-list')).scrollbarColor")
    const box = await contents.executeJavaScript("(()=>{const r=document.querySelector('.left-panel__project-conversation-list').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+10}})()")
    contents.sendInputEvent({ type: "mouseMove", x: Math.round(box.x), y: Math.round(box.y) })
    await settle()
    const hoverColor = await contents.executeJavaScript("getComputedStyle(document.querySelector('.left-panel__project-conversation-list')).scrollbarColor")
    if (idleColor === hoverColor) throw Error("Hover did not reveal the native conversation scrollbar")

    await contents.executeJavaScript("document.querySelector('.left-panel__conversation-menu-button').click()")
    await until("document.querySelectorAll('.left-panel__conversation-list button').length===39")
    await contents.executeJavaScript("document.querySelector('.left-panel__conversation-search-input').focus()")
    await contents.insertText("Other Chat 7")
    await until("document.querySelectorAll('.left-panel__conversation-list button').length===1")
    await contents.executeJavaScript("document.querySelector('.left-panel__conversation-list button').click()")
    await until("document.querySelector('.hh-chat-container')?.dataset.conversationId==='other-7'")
    await until(visible)
    await contents.executeJavaScript("document.querySelector('.left-panel__conversation-menu-button').click()")
    await contents.executeJavaScript("document.querySelector('.left-panel__conversation-new-button').click()")
    await until("document.querySelector('.hh-chat-container')?.dataset.conversationId==='created-2'")
    await until(visible)
    const createRequests = requests.filter(request => request.method === "create")
    if (createRequests.length !== 2 || createRequests[1].repositoryPath !== "D:/other")
      throw Error("Selecting a repository conversation in the menu lost its repository owner")
    await until("document.querySelector('.left-panel__nav .left-panel__conversation.is-active')?.closest('[data-project-path]')?.dataset.projectPath==='D:/other'")
    await settle()
    const screenshot = await contents.capturePage()
    writeFileSync(join(artifacts, "navigation.png"), screenshot.toPNG())
    console.log(JSON.stringify({ navigation: true, createdVisible: true, successfulSend: true,
      stableRow: true, manualScrollPreserved: true, restoredVisible: true,
      hoverScrollbar: true, repositoryMenu: true, lateCatalog: true, artifacts }))
  } finally {
    ipcMain.removeHandler("fixture:request")
    win.destroy()
  }
  return undefined
}
void verifyNavigation().then(() => app.quit(), cause => { console.error(cause); app.exit(1) })
