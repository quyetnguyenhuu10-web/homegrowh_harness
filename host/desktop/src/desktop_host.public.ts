import { app, BrowserWindow, ipcMain, type WebContents } from "electron"
import { randomBytes, randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { createRemoteHostRuntime } from "./host_runtime_client.public.js"
import { registerDesktopSystemIpc } from "./desktop_host.system_ipc.support_public.js"
import { extensionList, extensionOpenContext, extensionBusinessRequest, extensionCatalog, extensionHandle } from "../../renderer/src/extension_surface.contract.js"
import { createExtensionSurfaceOwner } from "./extension_surface.owner.js"
import { createVendorChildSurfaceOwner, isVendorExtension } from "./vendor_child_surface.owner.js"
import { parseExtensionEmbedding } from "./extension_embedding.contract.js"
import { desktopJobOwner } from "./desktop_host.job_owner.support_public.js"
import { createDesktopShutdown } from "./desktop_shutdown.owner.js"
import { createDesktopUpdateOwner } from "./desktop_update.owner.js"
import { createHostSearchHistory } from "./host_search_history.owner.js"
import { registerChatSurfaceNativeOwner } from "./chat_surface_native.owner.js"
import { createWorkspaceFrontendNativeOwner } from "./workspace_frontend_native.owner.js"
import { createDesktopApplicationOwner, applicationTabs, type ApplicationTab } from "./desktop_application.owner.js"
import type { HomePresentation } from "../../renderer/applications/application.contract.js"
import { startWorkspaceHeaderHttp } from "./workspace_header_http.owner.js"
import { registerDesktopUpdateNativeOwner } from "./desktop_update_native.owner.js"
import { error, object, isRequest, isChatUIProps, isChatUIAction, type Result } from "@hh/desktop-protocol"


const root = resolve(__dirname, "../../..")
const argument = (key: string) => {
  const index = process.argv.indexOf(key)
  return index < 0 ? undefined : process.argv[index + 1]
}
// Only the two independent owner processes receive the launcher capability.
// Remove it before any extension worker can inherit the environment.
const extensionHostToken = process.env.HH_CHAT_EXTENSION_HOST_TOKEN
delete process.env.HH_CHAT_EXTENSION_HOST_TOKEN
const hostRuntimeUrl = process.env.HH_HOST_RUNTIME_URL
const hostRuntimeToken = process.env.HH_HOST_RUNTIME_TOKEN
delete process.env.HH_HOST_RUNTIME_URL
delete process.env.HH_HOST_RUNTIME_TOKEN
const workspaceFrontendUrl = process.env.HH_WORKSPACE_FRONTEND_URL
const workspaceFrontendControlToken = process.env.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN
delete process.env.HH_WORKSPACE_FRONTEND_URL
delete process.env.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN

function frontendConfiguration(entry = workspaceFrontendUrl, token = workspaceFrontendControlToken) {
  if (entry === undefined && token === undefined) return null
  if (!entry || !token || !/^[a-f0-9]{64}$/.test(token))
    throw error("workspace_frontend", "Incomplete Workspace Frontend capability")
  const url = new URL(entry)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password ||
    !["/index.html", "/chat-container.html"].includes(url.pathname) || url.hash || url.searchParams.get("hh_workspace_frontend") !== "1" ||
    url.searchParams.get("embedded") !== "1" || !url.searchParams.get("cap"))
    throw error("workspace_frontend", "Invalid Workspace Frontend entry")
  url.pathname = "/chat-container.html"
  const navigation = new URL(url.href)
  navigation.pathname = "/navigation.html"
  return { url: url.href, navigationUrl: navigation.href, origin: url.origin, token,
    partition: `hh-workspace-frontend-${randomUUID()}` }
}

async function launchWorkspaceFrontend(workspaceUrl: string) {
  const token = randomBytes(32).toString("hex")
  const installedNode = process.env.HH_EXECUTABLE_DIR
    ? resolve(process.env.HH_EXECUTABLE_DIR, "node/node.exe") : undefined
  const child = spawn(process.env.HH_WORKSPACE_FRONTEND_NODE
    ?? (installedNode && existsSync(installedNode) ? installedNode : "node"), [
    resolve(root, "workspace-frontend/server.mjs"), "--workspace-url", workspaceUrl,
    "--assets", resolve(root, "workspace-frontend/dist"), "--control-token", token, "--supervised",
  ], { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  try {
    const entry = await new Promise<string>((done, reject) => {
      let buffer = ""
      const timer = setTimeout(() => reject(error("workspace_frontend", "Frontend process startup timed out")), 10000)
      child.once("error", reject)
      child.once("exit", code => reject(error("workspace_frontend", "Frontend process exited", [{ code }])))
      child.stdout.on("data", chunk => {
        buffer += String(chunk)
        if (buffer.length > 8192) { reject(error("workspace_frontend", "Invalid startup response")); return }
        const end = buffer.indexOf("\n")
        if (end < 0) return
        try {
          const value: unknown = JSON.parse(buffer.slice(0, end))
          if (!object(value) || typeof value.url !== "string") throw Error("Invalid frontend entry")
          done(value.url)
        } catch (cause) { reject(cause) }
      })
      child.stderr.resume()
      child.once("close", () => clearTimeout(timer))
      timer.unref()
    })
    const configuration = frontendConfiguration(entry, token)!
    return { configuration, close: () => new Promise<void>(done => {
      if (child.exitCode !== null || child.signalCode !== null) { done(); return }
      const deadline = setTimeout(() => child.kill(), 8000)
      child.once("close", () => { clearTimeout(deadline); done() })
      child.stdin.end()
    }) }
  } catch (cause) {
    child.kill()
    throw cause
  }
}
// Host owns the runtime configuration selection for all extension workers.
// A portable Setup writes the selected paths to runtimev2.toml; development
// uses the same config format, with no plugin-specific binary path fallback.
process.env.HH_RUNTIME_CONFIG_PATH = resolve(argument("--runtime-config")
  ?? resolve(root, "configs/runtimev2.toml"))
const profile = resolve(argument("--profile") ?? resolve(root, "host/desktop/.local/profile"))
mkdirSync(profile, { recursive: true })
app.setPath("userData", profile)

let window: BrowserWindow | null = null
let chatUrl = ""
let workspaceEntry: { pluginId: string; url: string; remoteUrl?: string } | null = null
let closeWorkspace: (() => Promise<void>) | undefined
let exitCode = 0
const searchHistory = createHostSearchHistory(profile)
const resultError = (cause: unknown, operation: string): Result => ({
  value: null, error: normalize_error(cause, { source: "desktop", operation }),
})
// Desktop is a consumer of the independent Rust owner, never a fallback
// implementation of the extension backend.
async function connectHostRuntime() {
  if (!hostRuntimeUrl || !hostRuntimeToken) throw error("host_control", "Missing Rust Host Runtime capability")
  return createRemoteHostRuntime(hostRuntimeUrl, hostRuntimeToken)
}
const report = (cause: unknown, operation: string) =>
  process.stderr.write(`${JSON.stringify(resultError(cause, operation).error)}\n`)

// Errors raised during teardown cannot be read in a vanishing banner. Keep
// the original six-field error and all nested causes on disk before app.exit.
const reportShutdown = (cause: unknown) => {
  const original = resultError(cause, "shutdown").error
  try {
    appendFileSync(resolve(profile, "desktop-shutdown-errors.jsonl"),
      JSON.stringify({ recordedAt: new Date().toISOString(), error: original }) + "\n", "utf8")
  } catch (logFailure) { report(logFailure, "shutdown_error_log") }
  report(original, "shutdown")
}
const shutdown = createDesktopShutdown({
  requestQuit: () => app.quit(),
  hideWindow: () => { if (window && !window.isDestroyed()) window.hide() },
  cleanup: async () => { await closeWorkspace?.() },
  report: reportShutdown,
  exit: () => app.exit(exitCode),
})

async function run() {
  const embedding=parseExtensionEmbedding(readFileSync(resolve(root,"host/desktop/configs/extensions.toml"),"utf8"))
  let frontend = frontendConfiguration()
  const runtime = await connectHostRuntime()
  closeWorkspace = () => runtime.close()
  // The production Desktop always uses isolated conversation documents.
  const earlyWorkspace = !frontend ? await runtime.start() : undefined
  const frontendProcess = earlyWorkspace ? await launchWorkspaceFrontend(earlyWorkspace.url) : undefined
  if (frontendProcess) {
    frontend = frontendProcess.configuration
    closeWorkspace = async () => { try { await frontendProcess.close() } finally { await runtime.close() } }
  }
  const sendChat = runtime.chatRequest
  window = new BrowserWindow({
    title: "Homegrowth Harness", icon: resolve(root, "host/desktop/homegrowth_harness.ico"),
    width: 1320, height: 860, minWidth: 800, minHeight: 560,
    backgroundColor: "#101010", show: false, titleBarStyle: "hidden",
    titleBarOverlay: { color: "#222222", symbolColor: "#f0f0f0", height: 32 },
    webPreferences: { preload: resolve(__dirname, "preload.cjs"),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: true },
  })
  window.setMenu(null)
  window.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden") && !window?.isDestroyed()) window?.show()
  })
  const contents = window.webContents
  // Allocation client for Desktop's own Chat surfaces.
  const spawnFrontend=async(conversationId:string)=>{
    const config=frontend
    if(!config)throw error("chat_surface_open","Workspace Frontend unavailable")
    const headers={Authorization:"Bearer "+config.token,"Content-Type":"application/json"}
    const response=await fetch(new URL("/v1/surfaces",config.origin),{
      method:"POST",headers,body:JSON.stringify({conversationId}),redirect:"error",signal:AbortSignal.timeout(15000),
    })
    const value:unknown=await response.json()
    if(!response.ok||!object(value)||typeof value.surfaceId!=="string"||!/^[a-f0-9]{64}$/.test(value.surfaceId)||
      typeof value.url!=="string"||typeof value.pid!=="number"||!Number.isSafeInteger(value.pid)||value.pid<=0)
      throw error("chat_surface_open","Workspace Frontend did not allocate a child process",[{status:response.status}])
    const {surfaceId,url,pid}=value
    let released=false
    const close=async()=>{
      if(released)return
      const receipt=await fetch(new URL("/v1/surfaces/"+surfaceId,config.origin),{
        method:"DELETE",headers,redirect:"error",signal:AbortSignal.timeout(10000),
      })
      if(!receipt.ok)throw error("chat_surface_close","Workspace Frontend did not release the child process",[{status:receipt.status}])
      released=true
    }
    return {surfaceId,url,pid,close}
  }
  const vendorChildren=createVendorChildSurfaceOwner({
    async describe(surfaceId){
      const config=frontend
      if(!config)throw error("vendor_surface_verify","Workspace Frontend unavailable")
      const response=await fetch(new URL("/v1/surfaces/"+surfaceId,config.origin),{
        headers:{Authorization:"Bearer "+config.token},redirect:"error",signal:AbortSignal.timeout(10000),
      })
      if(response.status===404)return null
      if(!response.ok)throw error("vendor_surface_verify","Workspace Frontend verification failed",[{status:response.status}])
      return await response.json()
    },
    request:(id,endpoint,input)=>runtime.requestExtension({id,endpoint,input}),
    conversation:(extensionId,action,input)=>runtime.vendorConversation({...input,action,extensionId}),
  })
  const vendorIntents=new Map<string,symbol>()
  const extensionSurfaces = createExtensionSurfaceOwner(window, {
    kindOf: embedding.kindOf,
    async browserNavigate(pageId,query){
      const receipt=await runtime.requestExtension({id:"browser",endpoint:"navigate",input:{pageId,query}})
      if(receipt.error)throw receipt.error
      if(!object(receipt.value)||typeof receipt.value.url!=="string")throw Error("Invalid Browser navigation receipt")
      return receipt.value.url
    },
    authorizeChatChild:(id,pageId,url)=>vendorChildren.allows({id,pageId},url),
    verifyChatChild:(id,pageId,url)=>vendorChildren.verify({id,pageId},url),
    closePage: async (id,pageId) => {vendorIntents.delete(JSON.stringify([id,pageId]));await vendorChildren.close({id,pageId});const result=await runtime.closeExtension({id,pageId});if(result.error)throw result.error},
    async vendorIntent(id,pageId,intent){
      const page={id,pageId}
      if(intent.action==="close"){await vendorChildren.detach(page,intent.conversationId);return}
      const key=JSON.stringify([id,pageId]),revision=Symbol()
      vendorIntents.set(key,revision)
      try{
        const conversation=intent.action==="create"?await vendorChildren.create(page,intent.repositoryPath):
          await vendorChildren.authorize(page,intent.conversationId)
        const handle=extensionSurfaces.handleForPage(id,pageId)
        if(handle&&vendorIntents.get(key)===revision&&!contents.isDestroyed())
          contents.send("desktop:vendor-intent-selection",{conversation,handle})
      }catch(cause){
        if(vendorIntents.get(key)===revision&&extensionSurfaces.handleForPage(id,pageId))
          await vendorChildren.reportError(page,cause).catch(reportCause=>report(reportCause,"vendor_projection"))
        throw cause
      }
    },
    publishBrowser: state=>{if(!contents.isDestroyed())contents.send("desktop:extension-browser-state",state)},
    report: cause => report(cause,"extension_surface"),
  })
  contents.on("render-process-gone", (_event, details) => {
    report(error("renderer", "Desktop renderer exited", [{ reason: details.reason, exitCode: details.exitCode }]), "renderer")
  })
  let chatSurfaceOwner: ReturnType<typeof registerChatSurfaceNativeOwner> | null = null
  let completeFrontendReady: ((ready: boolean) => void) | undefined
  const frontendReady = frontend ? new Promise<boolean>(resolve => { completeFrontendReady = resolve }) : undefined
  const workspaceNative = frontend ? createWorkspaceFrontendNativeOwner(window, {
    url: frontend.url, partition: frontend.partition,
    preload: resolve(__dirname, "workspace_frontend_preload.cjs"),
    failed(cause) { completeFrontendReady?.(false); report(cause, "workspace_frontend") },
  }) : undefined
  const workspaceGuest = workspaceNative?.guest
  const navigationNative = frontend ? createWorkspaceFrontendNativeOwner(window, {
    url: frontend.navigationUrl, partition: frontend.partition,
    preload: resolve(__dirname, "workspace_frontend_preload.cjs"),
    failed(cause) { completeFrontendReady?.(false); report(cause, "workspace_navigation") },
  }) : undefined
  const navigationGuest = navigationNative?.guest
  let chatReady = false, navigationReady = false
  const applicationReady = new Set<ApplicationTab>()
  let homePresentation: HomePresentation = { title: "", navigationOpen: true, locale: "vi" }
  const finishFrontendReady = () => {
    if (!chatReady || !navigationReady) return
    completeFrontendReady?.(true)
    contents.send("desktop:workspace-frontend-ready", true)
    contents.send("desktop:application-language", homePresentation.locale)
  }
  const applications = frontend ? createDesktopApplicationOwner(window, {
    directory: resolve(__dirname, "applications"), preload: resolve(__dirname, "desktop_application_preload.cjs"),
    backendUrl: () => chatUrl, request: sendChat, newChat: performHeaderNewChat,
    report: cause => report(cause, "desktop_application"),
    ready(tab, ready) {
      if (ready) applicationReady.add(tab)
      else applicationReady.delete(tab)
      contents.send("desktop:application-ready", tab, ready)
    },
    locale(locale) {
      homePresentation = { ...homePresentation, locale }
      applications?.homeState(homePresentation)
      contents.send("desktop:application-language", locale)
    },
  }) : undefined
  let stopHeaderHttp: (() => void) | undefined
  // Chat and extension surfaces both require an exact once-use grant.
  contents.on("will-attach-webview", (event, preferences, params) => {
    if (frontend && params.partition === frontend.partition) { event.preventDefault(); return }
    const chat = chatSurfaceOwner?.authorizeWebview(preferences, params)
    if (chat === "allow") return
    if (chat === "deny") { event.preventDefault(); return }
    const extension = extensionSurfaces.authorizeWebview(preferences,params)
    if (extension === "allow") return
    if (extension === "deny") { event.preventDefault(); return }
    event.preventDefault()
  })
  contents.on("did-attach-webview", (_event, guest) => {
    if (chatSurfaceOwner?.bindWebview(guest)) return
    if (extensionSurfaces.bindWebview(guest)) return
    guest.close({waitForBeforeUnload:false})
  })
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", event => event.preventDefault())
  contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    void extensionSurfaces.clear().catch(cause => report(cause,"extension_navigation"))
  })
  contents.session.setPermissionRequestHandler((_sender, _permission, done) => done(false))
  const sender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== chatUrl)
      throw error("ipc", "Request came from an unknown renderer")
  }
  const workspaceSystemSender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    if (frontend && workspaceGuest && event.sender === workspaceGuest &&
      event.senderFrame === workspaceGuest.mainFrame && event.senderFrame.url === frontend.url) return
    sender(event)
  }
  // Only the exact main workspace guest may request Host-owned vendor actions.
  // Replies are correlated with the one pending invocation, not broadcast.
  const vendorRequests = new Map<string, (result: Result) => void>()
  ipcMain.on("desktop:workspace-frontend-vendor-result", (event, id: unknown, result: Result) => {
    try {
      sender(event)
      if (typeof id === "string") vendorRequests.get(id)?.(result)
    } catch (cause) { report(cause, "vendor_conversation") }
  })
  ipcMain.handle("desktop:workspace-frontend-vendor", async (event, request: unknown) => {
    try {
      const main = frontend && workspaceGuest && event.sender === workspaceGuest &&
        event.senderFrame === workspaceGuest.mainFrame && event.senderFrame.url === frontend.url
      const navigation = frontend && navigationGuest && event.sender === navigationGuest &&
        event.senderFrame === navigationGuest.mainFrame && event.senderFrame.url === frontend.navigationUrl
      if (!object(request) || !(main && ["catalog", "select", "draft", "open", "create", "chrome-right", "chrome-update", "overview", "history-visit", "history-forget", "language"].includes(String(request.action))
        || navigation && ["chrome-update", "icon-catalog"].includes(String(request.action))))
        throw error("vendor_conversation", "Invalid frontend vendor request")
      const id = randomUUID()
      return await new Promise<Result>((done, reject) => {
        const timer = setTimeout(() => {
          vendorRequests.delete(id)
          reject(error("vendor_conversation", "Host action deadline exceeded"))
        }, 25000)
        vendorRequests.set(id, result => {
          clearTimeout(timer); vendorRequests.delete(id); done(result)
        })
        contents.send("desktop:workspace-frontend-vendor", { ...request, requestId: id })
      })
    } catch (cause) { return resultError(cause, "vendor_conversation") }
  })
  ipcMain.on("desktop:workspace-frontend-icon-catalog-changed", event => {
    try {
      sender(event)
      if (navigationGuest && !navigationGuest.isDestroyed())
        navigationGuest.send("desktop:workspace-frontend-icon-catalog-changed")
    } catch (cause) { report(cause, "vendor_icon") }
  })
  ipcMain.on("desktop:workspace-frontend-ready", (event, ready: unknown) => {
    if (!frontend || typeof ready !== "boolean") return
    if (workspaceGuest && event.sender === workspaceGuest && event.senderFrame === workspaceGuest.mainFrame
      && event.senderFrame.url === frontend.url) chatReady = ready
    else if (navigationGuest && event.sender === navigationGuest && event.senderFrame === navigationGuest.mainFrame
      && event.senderFrame.url === frontend.navigationUrl) navigationReady = ready
    else return
    if (!ready) { completeFrontendReady?.(false); contents.send("desktop:workspace-frontend-ready", false); return }
    finishFrontendReady()
    if (chatReady && !stopHeaderHttp) {
      stopHeaderHttp = startWorkspaceHeaderHttp({
        origin: frontend.origin, token: frontend.token,
        receive: state => {
          homePresentation = { ...homePresentation, title: state.title, navigationOpen: state.navigationWidth > 0 }
          applications?.homeState(homePresentation)
          if (!contents.isDestroyed()) contents.send("desktop:workspace-frontend-header-state", state)
        },
        failed: cause => report(cause, "workspace_header"),
      })
    }
  })
  ipcMain.on("desktop:workspace-frontend-chrome", (event, value: unknown) => {
    try {
      sender(event)
      if (!workspaceGuest || workspaceGuest.isDestroyed() || !object(value)
        || typeof value.rightOpen !== "boolean" || !object(value.update)
        || typeof value.update.phase !== "string" || typeof value.update.title !== "string"
        || typeof value.update.busy !== "boolean") return
      workspaceGuest.send("desktop:workspace-frontend-chrome", value)
      if (navigationGuest && !navigationGuest.isDestroyed()) navigationGuest.send("desktop:workspace-frontend-chrome", value)
    } catch (cause) { report(cause, "workspace_chrome") }
  })
  ipcMain.on("desktop:workspace-frontend-overview-present", (event, value: unknown) => {
    try {
      sender(event)
      if (!workspaceGuest || workspaceGuest.isDestroyed() || !object(value)
        || typeof value.visible !== "boolean" || typeof value.html !== "string"
        || typeof value.title !== "string") return
      workspaceGuest.send("desktop:workspace-frontend-overview-present", value)
    } catch (cause) { report(cause, "workspace_overview") }
  })
  const historyRequests = new Map<string, (result: Result) => void>()
  ipcMain.on("desktop:workspace-frontend-history-result", (event, id: unknown, result: Result) => {
    if (!frontend || !workspaceGuest || event.sender !== workspaceGuest ||
      event.senderFrame !== workspaceGuest.mainFrame || event.senderFrame.url !== frontend.url ||
      typeof id !== "string") return
    historyRequests.get(id)?.(result)
  })
  ipcMain.handle("desktop:workspace-frontend-history-restore", async (event, location: unknown) => {
    try {
      sender(event)
      if (!workspaceGuest || workspaceGuest.isDestroyed() || !object(location)
        || typeof location.conversationId !== "string" || !["home", "mcp", "personalization"].includes(String(location.view)))
        throw error("workspace_history", "Invalid navigation destination")
      const id = randomUUID()
      return await new Promise<Result>((done, reject) => {
        const timer = setTimeout(() => { historyRequests.delete(id); reject(error("workspace_history", "Navigation restore timed out")) }, 20000)
        historyRequests.set(id, result => { clearTimeout(timer); historyRequests.delete(id); done(result) })
        workspaceGuest.send("desktop:workspace-frontend-history-restore", id, location)
      })
    } catch (cause) { return resultError(cause, "workspace_history") }
  })
  async function performHeaderNewChat(): Promise<Result> {
    if (!workspaceGuest || workspaceGuest.isDestroyed()) throw error("workspace_header", "Workspace is unavailable")
    const id = randomUUID()
    return await new Promise<Result>((done, reject) => {
      const timer = setTimeout(() => { historyRequests.delete(id); reject(error("workspace_header", "Header action timed out")) }, 20000)
      historyRequests.set(id, result => { clearTimeout(timer); historyRequests.delete(id); done(result) })
      workspaceGuest.send("desktop:workspace-frontend-header-action", id, "new-chat")
    })
  }
  ipcMain.handle("desktop:workspace-frontend-header-action", async (event, action: unknown) => {
    try {
      sender(event)
      if (action !== "new-chat")
        throw error("workspace_header", "Invalid header action")
      return await performHeaderNewChat()
    } catch (cause) { return resultError(cause, "workspace_header") }
  })
  ipcMain.handle("desktop:workspace-frontend-navigation", async (event, visible: unknown) => {
    try {
      sender(event)
      if (!frontend || !workspaceGuest || workspaceGuest.isDestroyed())
        throw error("workspace_frontend_navigation", "Workspace Frontend is unavailable")
      if (visible !== undefined && typeof visible !== "boolean")
        throw error("workspace_frontend_navigation", "Invalid navigation visibility")
      const response = await fetch(new URL("/workspace-control/navigation", frontend.origin), {
        method: visible === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${frontend.token}`, ...(visible === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(visible === undefined ? {} : { body: JSON.stringify({ visible }) }),
        signal: AbortSignal.timeout(10000), redirect: "error", cache: "no-store",
      })
      const value: unknown = await response.json()
      if (!response.ok || !object(value) || typeof value.visible !== "boolean" ||
        typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
        (visible !== undefined && value.visible !== visible))
        throw error("workspace_frontend_navigation", "Workspace Frontend did not confirm navigation state", [{ status: response.status }])
      return { value: { revision: value.revision, visible: value.visible }, error: null }
    } catch (cause) { return resultError(cause, "workspace_frontend_navigation") }
  })
  ipcMain.handle("desktop:application-layout", (event, rect: unknown) => {
    try {
      sender(event)
      if (!workspaceNative || !navigationNative || !applications || !object(rect)
        || !applicationTabs.includes(rect.active as ApplicationTab))
        throw error("workspace_frontend", "Workspace native views are unavailable")
      const validRect = (value: unknown): value is { x:number;y:number;width:number;height:number } =>
        object(value) && [value.x,value.y,value.width,value.height].every(n => typeof n === "number" && Number.isFinite(n))
        && Number(value.width) >= 0 && Number(value.height) >= 0
      const { navigation, chat, home, mcp, personalization } = rect
      if (!validRect(navigation) || !validRect(chat) || !validRect(home) || !validRect(mcp) || !validRect(personalization))
        throw error("workspace_frontend", "Invalid native view geometry")
      const active = rect.active as ApplicationTab
      applications.geometry({ home, mcp, personalization }, active)
      navigationNative.geometry(navigation)
      workspaceNative.geometry(chat)
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "workspace_frontend_geometry") }
  })
  const updates = createDesktopUpdateOwner({
    normalizeError: normalize_error,
    window: () => window,
    version: () => app.getVersion(),
    executable: () => process.execPath,
    quit: () => app.quit(),
  })
  ipcMain.handle("desktop:app-update", async (event, action: unknown) => {
    try {
      sender(event)
      if (action === "status") return { value: updates.status(), error: null }
      if (action === "check") return { value: await updates.check(), error: null }
      if (action === "download") {
        const result = await updates.download()
        // One user action: download, verify, hand off to visible NSIS, quit.
        return { value: result.phase === "ready" ? await updates.install() : result, error: null }
      }
      if (action === "install") return { value: await updates.install(), error: null }
      throw error("app_update", "Unknown app update action")
    } catch (cause) { return resultError(cause, "app_update") }
  })
  ipcMain.handle("desktop:workspace-entry", event => {
    try {
      sender(event)
      if (!workspaceEntry) throw error("workspace_entry", "Default workspace is not ready")
      return { value: frontend ? { ...workspaceEntry, independentFrontend: true } : workspaceEntry, error: null }
    } catch (cause) { return resultError(cause, "workspace_entry") }
  })
  ipcMain.handle("desktop:extensions-list", async event => {
    try { sender(event); const result=await runtime.listExtensions(); return result.error?result:{value:extensionList(result.value),error:null} }
    catch(cause){return resultError(cause,"extensions_list")}
  })
  ipcMain.handle("desktop:extensions-catalog",async event=>{
    try{sender(event);const result=await runtime.catalogExtensions();return result.error?result:{value:extensionCatalog(result.value),error:null}}
    catch(cause){return resultError(cause,"extensions_catalog")}
  })
  ipcMain.handle("desktop:extensions-install",async(event,raw:unknown)=>{
    try{
      sender(event);const id=extensionHandle(raw),result=await runtime.installExtension(id)
      if(result.error)return result
      if(id==="codex-gateway"||id==="antigravity"){const refresh=await runtime.refreshModels(id);if(refresh.error)report(refresh.error,"refresh_models")}
      return {value:extensionCatalog(result.value),error:null}
    }
    catch(cause){return resultError(cause,"extensions_install")}
  })
  ipcMain.handle("desktop:extensions-uninstall",async(event,raw:unknown)=>{
    try{
      sender(event);const id=extensionHandle(raw)
      await extensionSurfaces.closeExtension(id)
      const result=await runtime.uninstallExtension(id)
      if(result.error)return result
      if(id==="codex-gateway"||id==="antigravity"){const refresh=await runtime.refreshModels(id);if(refresh.error)report(refresh.error,"refresh_models")}
      return {value:extensionCatalog(result.value),error:null}
    }catch(cause){return resultError(cause,"extensions_uninstall")}
  })
  ipcMain.handle("desktop:extensions-open", async (event,raw:unknown) => {
    try {
      sender(event)
      const input=extensionOpenContext(raw), epoch=extensionSurfaces.epoch()
      const result=await runtime.openExtension(input)
      if(result.error)return result
      const surface=await extensionSurfaces.accept(input.id,result.value,epoch)
      if(isVendorExtension(input.id)){
        const page={id:input.id,pageId:extensionSurfaces.pageId(surface.handle,input.id)}
        // The page has its own snapshot/SSE. Catalog projection must not block
        // opening its renderer or the account controls.
        void vendorChildren.project(page).catch(async cause=>{
          if(!extensionSurfaces.pageIds(input.id).includes(page.pageId))return
          report(cause,"vendor_projection")
          await vendorChildren.reportError(page,cause).catch(error=>report(error,"vendor_projection"))
        })
      }
      return {value:surface,error:null}
    } catch(cause){return resultError(cause,"extensions_open")}
  })
  ipcMain.handle("desktop:extensions-request", async (event,raw:unknown)=>{
    try {sender(event);return await runtime.requestExtension(extensionBusinessRequest(raw))}
    catch(cause){return resultError(cause,"extensions_request")}
  })
  ipcMain.handle("desktop:extensions-repository",async(event,raw:unknown)=>{
    try{
      sender(event)
      if(!object(raw)||Object.keys(raw).length!==3||
        (raw.conversationId!==null&&typeof raw.conversationId!=="string")||
        (raw.repositoryPath!==null&&typeof raw.repositoryPath!=="string"))throw error("extensions_repository","Invalid repository context")
      const id=extensionHandle(raw.id)
      const input={conversationId:raw.conversationId,repositoryPath:raw.repositoryPath}
      const pageIds=extensionSurfaces.pageIds(id)
      // Existing app pages are identified only in Main, never by renderer data.
      const receipts=await Promise.all((pageIds.length?pageIds:[undefined]).map(pageId=>
        runtime.requestExtension({id,endpoint:"repository_update",input:{...input,...(pageId?{pageId}:{})}})))
      for(const receipt of receipts)if(receipt.error)throw receipt.error
      return {value:true,error:null}
    }catch(cause){return resultError(cause,"extensions_repository")}
  })
  ipcMain.handle("desktop:vendor-conversation",async(event,raw:unknown)=>{
    try {sender(event);if(!object(raw))throw error("vendor_conversation","Invalid vendor request");return await runtime.vendorConversation(raw)}
    catch(cause){return resultError(cause,"vendor_conversation")}
  })
  ipcMain.handle("desktop:vendor-projection-refresh",async event=>{
    try{
      sender(event)
      await Promise.all(["codex-gateway","antigravity"].flatMap(id=>extensionSurfaces.pageIds(id).map(pageId=>vendorChildren.project({id,pageId}))))
      return {value:true,error:null}
    }catch(cause){return resultError(cause,"vendor_projection")}
  })
  ipcMain.handle("desktop:refresh-models",async(event,id:unknown)=>{
    try {sender(event);if(typeof id!=="string")throw error("refresh_models","Invalid provider id");return await runtime.refreshModels(id)}
    catch(cause){return resultError(cause,"refresh_models")}
  })
  ipcMain.handle("desktop:extension-surface", async (event, request: unknown) => {
    try {
      sender(event)
      if (!object(request)) throw error("extension_surface","Invalid surface request")
      switch(request.method) {
        case "allocate": return {value:extensionSurfaces.allocate(request.handle),error:null}
        case "ready": return {value:await extensionSurfaces.awaitReady(request.handle),error:null}
        case "geometry": return {value:extensionSurfaces.geometry(request.handle,request.bounds),error:null}
        case "vendor-select": {
          if(typeof request.id!=="string"||!isVendorExtension(request.id)||typeof request.conversationId!=="string")
            throw error("vendor_conversation","Invalid vendor selection")
          const pageId=extensionSurfaces.pageId(request.handle,request.id)
          await vendorChildren.select({id:request.id,pageId},request.conversationId)
          return {value:true,error:null}
        }
        case "browser": {
          if(request.action==="navigate"){
            if(typeof request.url!=="string"||request.url.length>8192)throw error("browser_navigate","Invalid query")
            const pageId=extensionSurfaces.pageId(request.handle,"browser")
            const receipt=await runtime.requestExtension({id:"browser",endpoint:"navigate",input:{pageId,query:request.url}})
            if(receipt.error)return receipt
            if(!object(receipt.value)||typeof receipt.value.url!=="string")throw error("browser_navigate","Invalid navigation receipt")
            return {value:await extensionSurfaces.browserAction(request.handle,"navigate",receipt.value.url),error:null}
          }
          return {value:await extensionSurfaces.browserAction(request.handle,request.action),error:null}
        }
        case "close": await extensionSurfaces.close(request.handle);return {value:true,error:null}
        default: throw error("extension_surface","Unknown surface request")
      }
    } catch(cause) {return resultError(cause,"extension_surface")}
  })
  registerDesktopSystemIpc({sender, workspaceSystemSender, resultError, searchHistory, error})
  chatSurfaceOwner = registerChatSurfaceNativeOwner({
    window, url: () => chatUrl, assertParentSender: sender, resultError,
    ...(frontend ? {spawnFrontend} : {}),
    protocol: { error, object, isChatUIProps, isChatUIAction },
  })
  ipcMain.handle("desktop:chat-request", async (event, request: unknown) => {
    try {
      if (event.sender === contents) sender(event)
      else if (chatSurfaceOwner) chatSurfaceOwner.assertChatSender(event)
      else throw error("chat_request", "Chat Workspace surface owner is unavailable")
      if (!isRequest(request) || request.method === "shutdown")
        throw error("chat_request", "Invalid or forbidden Chat Workspace request")
      const result = await sendChat(request)
      if (event.sender !== contents) chatSurfaceOwner?.recordDraftRequest(event, request, result)
      return result
    } catch (cause) { return resultError(cause, "chat_request") }
  })
  registerDesktopUpdateNativeOwner({
    window, assertParentSender: sender, resultError,
  })
  contents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) chatSurfaceOwner?.clear()
  })
  window.on("close", shutdown.onWindowClose)
  const workspace = earlyWorkspace ?? await runtime.start()
  chatUrl = workspace.url
  applications?.start()
  workspaceEntry = workspace.entry
  closeWorkspace = async () => {
    try { await extensionSurfaces.clear() }
    finally { try { await chatSurfaceOwner?.closeAll() }
    finally {
      stopHeaderHttp?.()
      workspaceNative?.close()
      navigationNative?.close()
      applications?.close()
      try { await frontendProcess?.close() } finally { await runtime.close() }
    }
    }
  }
  await window.loadURL(chatUrl)
  if (applications) contents.send("desktop:application-language", homePresentation.locale)
  if (frontendReady) {
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const ready = await Promise.race([frontendReady, new Promise<false>(resolve => { deadline = setTimeout(() => resolve(false), 20000) })])
      if (!ready) throw error("workspace_frontend", "Independent Workspace Frontend failed to mount")
    } finally { clearTimeout(deadline) }
  }
  if (process.argv.includes("--startup-check")) {
    // Only the explicit, isolated stack check uses this path. Verify the
    // actual mounted renderer and its bootstrap RPC, not merely the HTML.
    await contents.executeJavaScript(`(async () => {
      const root = document.getElementById("root");
      if (!root) throw Error("Chat renderer mount node is absent");
      if (!root.childElementCount) await new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (root.childElementCount) { clearTimeout(deadline); observer.disconnect(); resolve(); }
        });
        const deadline = setTimeout(() => { observer.disconnect(); reject(Error("Chat renderer did not mount")); }, 7000);
        observer.observe(root, { childList: true });
      });
      const response = await fetch(new URL("api", location.href), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method: "bootstrap" } }),
      });
      const packet = await response.json();
      if (!response.ok || packet.error !== null || !Array.isArray(packet.value?.conversations)
          || (!packet.value.selectedId && !packet.value.newChatRepositoryPath))
        throw Error("Chat renderer bootstrap failed");
      const preferenceResponse = await fetch(new URL("api", location.href), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method: "get_ui_preferences" } }),
      });
      const preferences = await preferenceResponse.json();
      if (!preferenceResponse.ok || preferences.error !== null || !preferences.value
          || JSON.stringify(preferences.value) !== JSON.stringify(packet.value.uiPreferences))
        throw Error("Chat renderer preference recovery failed: " + JSON.stringify(preferences.error));
    })()`)
    if (frontend) {
      if (!workspaceGuest) throw error("workspace_frontend", "Missing isolated guest")
      const guest = workspaceGuest as WebContents
      if (guest.getOSProcessId() === contents.getOSProcessId())
        throw error("workspace_frontend", "Workspace and Host share a renderer process")
      if (!applications) throw error("desktop_application", "Missing independent applications")
      const homeGuest = applications.owners.home.guest, mcpGuest = applications.owners.mcp.guest
      const preferencesGuest = applications.owners.personalization.guest
      const waitFor = async (target: WebContents, condition: string) => {
        await target.executeJavaScript(`(async()=>{
          const ready=()=>Boolean(${condition});
          if(ready())return;
          await new Promise((done,reject)=>{
            const observer=new MutationObserver(()=>{if(ready()){clearTimeout(timer);observer.disconnect();done()}});
            const timer=setTimeout(()=>{observer.disconnect();reject(Error("Renderer assertion timed out: "+${JSON.stringify(condition)}+"; "+document.body.innerText.slice(0,500)))},10000);
            observer.observe(document.documentElement,{subtree:true,attributes:true,childList:true,characterData:true});
          })
        })()`)
      }
      await Promise.all([homeGuest,mcpGuest,preferencesGuest].map(target => waitFor(target,'document.documentElement.dataset.applicationReady==="true"')))
      const nativeChildren = window.contentView.children.filter(child =>
        "webContents" in child && child.webContents !== contents)
      if (!workspaceNative || !navigationNative || !navigationGuest || nativeChildren.length !== 5
        || !nativeChildren.includes(workspaceNative.view) || !nativeChildren.includes(navigationNative.view)
        || applicationTabs.some(tab => !nativeChildren.includes(applications.owners[tab].view))
        || await contents.executeJavaScript('!!document.querySelector("#hh-host-workspace webview, #hh-host-workspace .left-panel, #hh-host-workspace .hh-chat-container, #hh-host-workspace .hh-mcp-workspace__list, #hh-host-workspace .hh-personalization__inner") || document.querySelectorAll("#hh-host-workspace-rail > button[aria-current]").length!==1'))
        throw error("desktop_application", "Host must own five distinct native documents and the rail", [{ count: nativeChildren.length }])
      for (const tab of applicationTabs) {
        const target = applications.owners[tab].guest
        if (target.getURL() !== applications.urls[tab] || target.getOSProcessId() === contents.getOSProcessId()
          || await target.executeJavaScript('location.protocol!=="file:" || !!window.desktopNative || !!document.querySelector(".hh-app-rail,.left-panel,.hh-chat-container")'))
          throw error("desktop_application", "Application renderer crossed its ownership boundary", [{ tab }])
      }
      if (new URL(guest.getURL()).pathname !== "/chat-container.html" || new URL(navigationGuest.getURL()).pathname !== "/navigation.html"
        || await guest.executeJavaScript('!document.querySelector(".hh-chat-container") || !!document.querySelector(".left-panel,.hh-app-rail,.chat-header")')
        || await navigationGuest.executeJavaScript('!document.querySelector(".left-panel") || !!document.querySelector(".hh-app-rail,.hh-chat-container,.chat-header")'))
        throw error("workspace_frontend", "Navigation and ChatContainer documents are not independent")
      if (process.argv.includes("--hidden")) {
        for (const target of [contents, guest, navigationGuest]) {
          target.debugger.attach("1.3")
          await target.debugger.sendCommand("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-reduced-motion", value: "reduce" }],
          })
        }
      }
      const verifyLayout = async (visible: boolean) => {
        const measured = await contents.executeJavaScript(`(async()=>{
          const frame=document.getElementById("hh-host-workspace-frame");
          const nav=document.getElementById("hh-workspace-navigation-view"),chat=document.getElementById("hh-workspace-frontend-view");
          const header=document.getElementById("hh-host-chat-header"),split=document.getElementById("hh-host-workspace-navigation-split");
          const n=nav.getBoundingClientRect(),c=chat.getBoundingClientRect(),h=header.getBoundingClientRect(),f=frame.getBoundingClientRect();
          return {open:frame.dataset.navigationOpen,width:n.width,expected:Number(split.getAttribute("aria-valuenow")),navTop:n.top-frame.getBoundingClientRect().top,
            gap:c.left-n.right,headerLeft:h.left-n.right,headerTop:h.top-n.top,headerBottom:c.top-h.bottom,chatRight:f.right-c.right};
        })()`)
        if (measured.open !== String(visible) || Math.abs(measured.width - (visible ? measured.expected - 1 : 0)) > 1
          || Math.abs(measured.navTop)>1 || Math.abs(measured.headerLeft)>2 || Math.abs(measured.headerTop)>2
          || Math.abs(measured.headerBottom)>1 || Math.abs(measured.gap-(visible?6:1))>2 || Math.abs(measured.chatRight)>2)
          throw error("workspace_frontend", "Restored workspace geometry disagrees", [measured])
      }
      await verifyLayout(true)
      const verifyFramePaint = async (visible: boolean) => {
        const hostPaint = await contents.executeJavaScript(`(()=>{
          const nav=getComputedStyle(document.querySelector("#hh-host-workspace-frame > .left-panel-host"));
          const chat=getComputedStyle(document.querySelector("#hh-host-workspace-frame > .hh-chat-pane"));
          const header=getComputedStyle(document.getElementById("hh-host-chat-header"));
          const dock=getComputedStyle(document.getElementById("hh-host-panel"));
          return {navBg:nav.backgroundColor,navTop:nav.borderTopColor,navBottom:nav.borderBottomColor,
            navRadius:nav.borderTopLeftRadius,chatBg:chat.backgroundColor,headerBg:header.backgroundColor,
            rail:getComputedStyle(document.getElementById("hh-host-workspace-rail")).backgroundColor,
            chatRadius:chat.borderBottomRightRadius,chatLeftRadius:chat.borderBottomLeftRadius,
            chatTop:chat.borderTopColor,chatRight:chat.borderRightColor,dockTop:dock.borderTopColor,dockRight:dock.borderRightColor};
        })()`)
        const navigationPaint = await navigationGuest.executeJavaScript(`(()=>{
          const frame=getComputedStyle(document.querySelector(".hh-workspace-navigation-only"));
          const wrap=getComputedStyle(document.querySelector(".left-panel-host"));
          const panel=getComputedStyle(document.querySelector(".left-panel"));
          return {frame:frame.backgroundColor,wrap:wrap.backgroundColor,
            panel:panel.backgroundColor,radius:wrap.borderTopLeftRadius,top:wrap.borderTopColor,bottom:wrap.borderBottomColor};
        })()`)
        const chatPaint = await guest.executeJavaScript(`(()=>{
          const frame=getComputedStyle(document.querySelector(".hh-workspace-chat-only"));
          const pane=getComputedStyle(document.querySelector(".hh-chat-pane"));
          const chat=getComputedStyle(document.querySelector(".hh-chat-container"));
          return {frame:frame.backgroundColor,pane:pane.backgroundColor,chat:chat.backgroundColor,
            top:chat.borderTopWidth,paneTop:pane.borderTopWidth,lowerRight:pane.borderBottomRightRadius,lowerLeft:pane.borderBottomLeftRadius};
        })()`)
        const homePaint = await homeGuest.executeJavaScript('getComputedStyle(document.querySelector(".hh-home-title")).color')
        if (hostPaint.navBg !== "rgb(29, 29, 29)" || hostPaint.chatBg !== "rgb(25, 25, 25)"
          || hostPaint.headerBg !== hostPaint.chatBg || homePaint !== "rgb(226, 226, 226)"
          || hostPaint.navRadius !== "16px" || hostPaint.chatRadius !== "16px"
          || hostPaint.chatTop !== "rgb(41, 41, 41)" || hostPaint.chatRight !== hostPaint.chatTop
          || hostPaint.dockTop !== hostPaint.chatTop || hostPaint.dockRight !== hostPaint.chatTop
          || hostPaint.chatLeftRadius !== (visible ? "0px" : "16px")
          || (visible && (hostPaint.navTop !== "rgb(41, 41, 41)" || hostPaint.navBottom !== "rgb(59, 59, 59)"))
          || hostPaint.rail !== "rgb(34, 34, 34)" || navigationPaint.panel !== hostPaint.navBg
          || navigationPaint.frame !== "rgba(0, 0, 0, 0)" || navigationPaint.wrap !== "rgba(0, 0, 0, 0)"
          || navigationPaint.radius !== "16px" || (visible && (navigationPaint.top !== "rgba(0, 0, 0, 0)" || navigationPaint.bottom !== "rgba(0, 0, 0, 0)"))
          || chatPaint.frame !== "rgba(0, 0, 0, 0)" || chatPaint.pane !== hostPaint.chatBg
          || chatPaint.chat !== hostPaint.chatBg || chatPaint.top !== "0px" || chatPaint.paneTop !== "0px"
          || chatPaint.lowerRight !== "15px" || chatPaint.lowerLeft !== (visible ? "0px" : "15px"))
          throw error("workspace_frontend", "Original frame palette or border mismatch", [{ visible, hostPaint, navigationPaint, chatPaint }])
        // Computed styles alone cannot detect a native layer covering a
        // correctly styled Host border. Verify the actual allocated bounds.
        const edges = await contents.executeJavaScript(`(()=>{
          const pane=document.getElementById("hh-host-workspace-chat"), style=getComputedStyle(pane);
          const p=pane.getBoundingClientRect(), split=document.getElementById("hh-host-workspace-navigation-split");
          const s=split.getBoundingClientRect(), header=document.getElementById("hh-host-chat-header").getBoundingClientRect();
          const line=split.firstElementChild.getBoundingClientRect();
          const center=(line.left+line.right)/2;
          const topHit=document.elementFromPoint(center,header.top+header.height/2);
          const bodyHit=document.elementFromPoint(center,header.bottom+30);
          return {right:p.right,bottom:p.bottom,rightStroke:parseFloat(style.borderRightWidth),
            bottomStroke:parseFloat(style.borderBottomWidth),pixel:1/devicePixelRatio,
            splitLeft:line.left,splitRight:line.right,splitWidth:line.width,
            topHit:split.contains(topHit),bodyHit:split.contains(bodyHit)};
        })()`)
        const actual = workspaceNative.view.getBounds(), navBounds = navigationNative.view.getBounds()
        const zoom = contents.getZoomFactor()
        if (actual.x + actual.width > Math.floor((edges.right - edges.rightStroke - edges.pixel) * zoom + 0.001)
          || actual.y + actual.height > Math.floor((edges.bottom - edges.bottomStroke - edges.pixel) * zoom + 0.001)
          || (visible && (!edges.topHit || !edges.bodyHit || Math.abs(edges.splitWidth - 1)>0.01
            || navBounds.x + navBounds.width > Math.floor(edges.splitLeft * zoom + 0.001))))
          throw error("workspace_frontend", "Native bounds cover original physical stroke", [{ visible, edges, actual, navBounds, zoom }])
      }
      await verifyFramePaint(true)
      await waitFor(homeGuest, 'document.querySelector(".hh-home-title")?.textContent')
      const currentTitle = await homeGuest.executeJavaScript('document.querySelector(".hh-home-title").textContent')
      const chrome = await contents.executeJavaScript(`(async () => {
        const header=document.getElementById("hh-host-chat-header"), right=document.getElementById("hh-host-right-toggle");
        const overview=document.getElementById("hh-overview-toggle");
        if (!header || !right || !overview) throw Error("Host DOM header missing");
        const h=header.getBoundingClientRect(),r=right.getBoundingClientRect(),o=overview.getBoundingClientRect();
        return {height:h.height, right:[h.right-r.right,r.top-h.top,r.width,r.height],
          overview:[r.left-o.right,o.top-h.top,o.width,o.height], bottom:h.bottom};
      })()`)
      if (chrome.height!==52 || chrome.right.some((n: number,i:number)=>Math.abs(n-[12,12,30,30][i]!)>1)
        || Math.abs(chrome.overview[0]-12)>2 || Math.abs(chrome.overview[1]-11)>2
        || !workspaceNative || Math.abs(workspaceNative.view.getBounds().y-chrome.bottom*contents.getZoomFactor())>1
        || await guest.executeJavaScript('!!document.querySelector(".chat-header, #hh-overview-toggle, #hh-host-right-toggle")'))
        throw error("workspace_header", "Host DOM header geometry or ownership mismatch", [chrome])
      await contents.executeJavaScript('document.getElementById("hh-overview-toggle").click()')
      await guest.executeJavaScript(`(async()=>{
        const ready=()=>!!document.querySelector(".hh-chat-container[data-host-overview-open=true]");
        if(!ready())await new Promise((done,reject)=>{
          const observer=new MutationObserver(()=>{if(ready()){clearTimeout(timer);observer.disconnect();done()}});
          const timer=setTimeout(()=>{observer.disconnect();reject(Error("Overview mirror receipt missing"))},5000);
          observer.observe(document.body,{attributes:true,childList:true,subtree:true});
        });
      })()`)
      await contents.executeJavaScript('document.getElementById("hh-overview-toggle").click()')
      process.stdout.write("Desktop Home: independent title renderer, Host Overview action and header geometry verified\n")
      const headerBoot = await sendChat({ method: "bootstrap" })
      if (headerBoot.error || !object(headerBoot.value) || !Array.isArray(headerBoot.value.conversations))
        throw error("workspace_header", "Cannot verify backend title")
      const selectedHeaderId = headerBoot.value.selectedId
      const headerConversation = headerBoot.value.conversations.find(row => object(row) && row.id === selectedHeaderId)
      if (object(headerConversation) && typeof headerConversation.id === "string" && typeof headerConversation.title === "string") {
        if (currentTitle !== headerConversation.title)
          throw error("workspace_header", "Host title differs from backend catalog")
        if (process.env.HH_TEST_HEADER_RENAME === "1" && headerConversation.title === "Header fixture: original title") {
          const renamed = await sendChat({ method: "rename_conversation", conversationId: headerConversation.id,
            title: "Header fixture: renamed title" })
          if (renamed.error) throw renamed.error
          await waitFor(homeGuest, 'document.querySelector(".hh-home-title").textContent==="Header fixture: renamed title"')
          process.stdout.write("Desktop Home: backend rename updates independent title renderer\n")
        }
      }
      for (const visible of [false, true]) {
        await contents.executeJavaScript(`(async () => {
          const button = document.getElementById("hh-host-navigation-toggle");
          if (!button) throw Error("Host navigation button missing");
          const wait = predicate => new Promise((resolve, reject) => {
            if (predicate()) return resolve();
            const observer = new MutationObserver(() => {
              if (predicate()) { clearTimeout(deadline); observer.disconnect(); resolve(); }
            });
            const deadline = setTimeout(() => { observer.disconnect(); reject(Error("Navigation acknowledgement timed out")); }, 12000);
            observer.observe(button, { attributes: true });
          });
          await wait(() => !button.disabled && button.hasAttribute("aria-pressed"));
          button.click();
          await wait(() => !button.disabled && button.getAttribute("aria-pressed") === "${visible}");
        })()`)
        const actual = await contents.executeJavaScript('document.getElementById("hh-host-workspace-frame")?.dataset.navigationOpen')
        if (actual !== String(visible)) throw error("workspace_frontend", "Guest did not commit navigation visibility")
        await verifyLayout(visible)
        await verifyFramePaint(visible)
      }
      await contents.executeJavaScript('document.getElementById("hh-host-workspace-navigation-split").dispatchEvent(new KeyboardEvent("keydown",{key:"Home",bubbles:true}))')
      await verifyLayout(true)
      await contents.executeJavaScript('document.getElementById("hh-host-workspace-navigation-split").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}))')
      await verifyLayout(true)
      process.stdout.write("Desktop: five distinct WebContentsViews, original frame and splitter geometry verified\n")
      process.stdout.write("Workspace Frontend: original palette, transparent native edges and frame radii verified\n")
      if (process.env.HH_TEST_HEADER_RENAME === "1") {
        await navigationGuest.executeJavaScript(`(async()=>{
          const target=()=>document.querySelector('button.left-panel__conversation[title="Header fixture: navigation target"]');
          if(!target())await new Promise((done,reject)=>{
            const observer=new MutationObserver(()=>{if(target()){clearTimeout(timer);observer.disconnect();done()}});
            const timer=setTimeout(()=>{observer.disconnect();reject(Error("Navigation target not projected"))},10000);
            observer.observe(document.body,{childList:true,subtree:true,attributes:true});
          });
          target().click();
        })()`)
        await waitFor(homeGuest, 'document.querySelector(".hh-home-title").textContent==="Header fixture: navigation target"')
        process.stdout.write("Workspace Frontend: navigation document selects chat and Home title\n")
      }
      if (process.env.HH_TEST_APPLICATIONS === "1") {
        const mcpUrl = process.env.HH_TEST_APPLICATION_MCP_URL
        const fontPath = process.env.HH_TEST_APPLICATION_FONT
        if (!mcpUrl || !fontPath) throw error("application_test", "Missing isolated application fixture")
        const select = async (tab: ApplicationTab, historyButton?: number) => {
          if (historyButton === undefined) await contents.executeJavaScript(`document.querySelector(".hh-app-rail__${tab}").click()`)
          else await contents.executeJavaScript(`document.querySelectorAll(".hh-titlebar-history__button")[${historyButton}].click()`)
          await waitFor(contents, `document.getElementById("hh-host-workspace-frame").dataset.nativeActiveView===${JSON.stringify(tab)}`)
          for (const name of applicationTabs) if (applications.owners[name].view.getVisible() !== (name === tab))
            throw error("application_test", "Native application visibility mismatch", [{ tab, name }])
          if (workspaceNative.view.getVisible() !== (tab === "home") || navigationNative.view.getVisible() !== (tab === "home"))
            throw error("application_test", "Workspace visibility mismatch", [{ tab }])
        }
        await guest.executeJavaScript(`(()=>{
          window.__retainedApplicationChat=document.querySelector(".hh-chat-container");
          window.__retainedApplicationComposer=document.querySelector(".chat-composer");
          const input=document.querySelector(".chat-composer__input");
          if(!input)throw Error("Composer missing");
          const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;
          setter.call(input,"Retained draft across Desktop applications");input.dispatchEvent(new Event("input",{bubbles:true}));
        })()`)
        await select("mcp")
        await waitFor(mcpGuest, 'document.querySelector(".hh-mcp-workspace__add")')
        if (!await mcpGuest.executeJavaScript('window.hhApplication.request({method:"shutdown"}).then(r=>!!r.error)'))
          throw error("application_test", "MCP renderer acquired an unauthorized backend operation")
        if (!await mcpGuest.executeJavaScript('window.hhApplication.font({action:"list"}).then(r=>!!r.error)'))
          throw error("application_test", "MCP renderer acquired Personalization font authority")
        await mcpGuest.executeJavaScript('document.querySelector(".hh-mcp-workspace__add").click()')
        await waitFor(mcpGuest, 'document.querySelector(".hh-panel-mcp input[type=url]")')
        await mcpGuest.executeJavaScript(`(()=>{
          const set=(selector,value)=>{const node=document.querySelector(selector);Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(node,value);node.dispatchEvent(new Event("input",{bubbles:true}))};
          set(".hh-panel-mcp input[required]:not([type=url])","Desktop split MCP");
          set(".hh-panel-mcp input[type=url]",${JSON.stringify(mcpUrl)});
        })()`)
        await waitFor(mcpGuest, 'document.querySelector(".hh-panel-mcp button[type=submit]") && !document.querySelector(".hh-panel-mcp button[type=submit]").disabled')
        await mcpGuest.executeJavaScript('document.querySelector(".hh-panel-mcp button[type=submit]").click()')
        await waitFor(mcpGuest, 'document.querySelector(".hh-mcp-workspace__item")?.textContent.includes("Desktop split MCP") && document.querySelector(".hh-mcp-workspace__status-text")?.textContent.includes("Chưa kết nối")')
        const toggleMcp = async (label: string) => {
          await mcpGuest.executeJavaScript('document.querySelector(".hh-mcp-workspace__status-trigger").click()')
          await waitFor(mcpGuest, 'document.querySelector(".hh-mcp-workspace__connection-menu button")')
          await mcpGuest.executeJavaScript('document.querySelector(".hh-mcp-workspace__connection-menu button").click()')
          await waitFor(mcpGuest, `document.querySelector(".hh-mcp-workspace__status-text")?.textContent.includes(${JSON.stringify(label)}) && !document.querySelector(".hh-mcp-workspace__status-trigger").disabled`)
        }
        await toggleMcp("Đã kết nối")
        process.stdout.write("Desktop applications: MCP create and real native connect verified\n")
        await select("home")
        await waitFor(guest, 'document.querySelector(".chat-composer__add:not(:disabled)")')
        await guest.executeJavaScript('document.querySelector(".chat-composer__add").click()')
        await waitFor(guest, 'document.querySelector(".composer-add-panel")?.textContent.includes("Desktop split MCP")')
        await guest.executeJavaScript('document.querySelector(".chat-composer__add").click()')
        await select("mcp")
        await toggleMcp("Chưa kết nối")
        const disconnected = await sendChat({ method: "mcp_list" })
        if (disconnected.error || !object(disconnected.value) || !Array.isArray(disconnected.value.servers)
          || !disconnected.value.servers.some(server => object(server) && server.name === "Desktop split MCP" && server.connected === false))
          throw error("application_test", "MCP disconnect did not reach backend")
        await mcpGuest.executeJavaScript('document.querySelector(".hh-mcp-workspace__add").click()')
        await waitFor(mcpGuest, 'document.querySelector(".hh-panel-mcp")')
        await select("personalization")
        await waitFor(preferencesGuest, 'document.querySelector(".hh-personalization__choice")')
        const verifySettingsMenu = async () => {
          const tabs = await preferencesGuest.executeJavaScript(`Array.from(document.querySelectorAll('.hh-personalization__nav-sections [role=tab]'), button => {
            const css = getComputedStyle(button);
            return { selected: button.getAttribute('aria-selected') === 'true', color: css.color, opacity: css.opacity, background: css.backgroundColor };
          })`)
          if (tabs.length !== 3 || tabs.filter((tab: { selected: boolean }) => tab.selected).length !== 1
            || tabs.some((tab: { selected: boolean; color: string; opacity: string; background: string }) => tab.selected
              ? tab.color !== "rgb(244, 244, 244)" || tab.opacity !== "1" || tab.background !== "rgb(48, 48, 48)"
              : tab.color !== "rgb(234, 234, 234)" || tab.opacity !== "0.72"))
            throw error("application_test", "Settings menu dark palette mismatch", [tabs])
        }
        await verifySettingsMenu()
        await preferencesGuest.executeJavaScript(`window.__applicationTestStop=window.hhApplication.subscribe(event=>{
          if(event.type==="ui_preferences_changed"&&event.preferences)document.documentElement.dataset.testPreferences=JSON.stringify(event.preferences);
        });document.querySelector(".hh-personalization__choice").click()`)
        await waitFor(preferencesGuest, 'document.querySelector("[role=option] [data-flag=en]")')
        await preferencesGuest.executeJavaScript('document.querySelector("[role=option] [data-flag=en]").closest("button").click()')
        await waitFor(contents, 'document.querySelector(".hh-app-rail__personalization").title==="Settings"')
        await waitFor(guest, 'document.documentElement.lang==="en"')
        await waitFor(navigationGuest, 'document.documentElement.lang==="en"')
        await preferencesGuest.executeJavaScript('document.querySelector("button[role=tab][id$=-session]").click()')
        await waitFor(preferencesGuest, 'document.querySelector(".hh-personalization__stepper-button:last-child")')
        await verifySettingsMenu()
        const retryCount = await preferencesGuest.executeJavaScript('Number(document.querySelector(".hh-personalization__stepper-value").textContent)')
        await preferencesGuest.executeJavaScript('document.querySelector(".hh-personalization__stepper-button:last-child").click()')
        await waitFor(preferencesGuest, `JSON.parse(document.documentElement.dataset.testPreferences||"{}").maxRequestRetries===${retryCount+1}`)
        await preferencesGuest.executeJavaScript('document.querySelector("button[role=tab][id$=-appearance]").click()')
        await waitFor(preferencesGuest, 'document.querySelector(".hh-personalization__font-library input[type=file]:not(:disabled)")')
        await verifySettingsMenu()
        preferencesGuest.debugger.attach("1.3")
        try {
          const { root: documentNode } = await preferencesGuest.debugger.sendCommand("DOM.getDocument")
          const { nodeId } = await preferencesGuest.debugger.sendCommand("DOM.querySelector", { nodeId: documentNode.nodeId, selector: ".hh-personalization__font-library input[type=file]" })
          await preferencesGuest.debugger.sendCommand("DOM.setFileInputFiles", { nodeId, files: [fontPath] })
        } finally { preferencesGuest.debugger.detach() }
        await waitFor(preferencesGuest, 'document.querySelector(".hh-personalization__font-list li")')
        await preferencesGuest.executeJavaScript('document.querySelector("[data-text-appearance=repository] .hh-personalization__font-toggle").click()')
        await waitFor(preferencesGuest, 'document.querySelector("[data-font-value^=HHFont_]")')
        const family = await preferencesGuest.executeJavaScript('document.querySelector("[data-font-value^=HHFont_]").dataset.fontValue')
        await preferencesGuest.executeJavaScript('document.querySelector("[data-font-value^=HHFont_]").click()')
        await waitFor(navigationGuest, `document.querySelector(".left-panel").style.getPropertyValue("--hh-repository-font")===${JSON.stringify(family)}`)
        await navigationGuest.executeJavaScript(`(async()=>{
          const family=${JSON.stringify(family)};
          const ready=()=>[...document.fonts].some(face=>face.family===family&&face.status==="loaded");
          for(let i=0;i<200&&!ready();i++)await new Promise(done=>setTimeout(done,25));
          if(!ready())throw Error("Imported font not loaded in Navigation document");
        })()`)
        await preferencesGuest.executeJavaScript('document.querySelector(".hh-personalization__font-list li button").click()')
        await waitFor(preferencesGuest, '!document.querySelector(".hh-personalization__font-list li")')
        await waitFor(navigationGuest, '!document.querySelector(".left-panel").style.getPropertyValue("--hh-repository-font")')
        const saved = await sendChat({ method: "get_ui_preferences" })
        if (saved.error || !object(saved.value) || saved.value.locale !== "en" || saved.value.maxRequestRetries !== retryCount+1
          || !object(saved.value.textAppearance) || !object(saved.value.textAppearance.repository) || saved.value.textAppearance.repository.fontFamily !== "")
          throw error("application_test", "Personalization persistence or font removal failed")
        await preferencesGuest.executeJavaScript('window.__applicationTestStop()')
        await select("home")
        await select("personalization", 0)
        await select("home", 1)
        await select("mcp")
        if (await mcpGuest.executeJavaScript('!!document.querySelector(".hh-panel-mcp")'))
          throw error("application_test", "Abandoned MCP form survived navigation")
        await select("home")
        if (!await guest.executeJavaScript(`document.querySelector(".hh-chat-container")===window.__retainedApplicationChat
          && document.querySelector(".chat-composer")===window.__retainedApplicationComposer
          && document.querySelector(".chat-composer__input").value==="Retained draft across Desktop applications"`))
          throw error("application_test", "Application switching remounted ChatContainer or lost draft")
        process.stdout.write("Desktop applications: MCP create/connect/disconnect, preferences, fonts, tab history and retained ChatContainer verified\n")
      }
      for (const target of [contents, guest, navigationGuest]) if (target.debugger.isAttached()) target.debugger.detach()
      process.stdout.write("Independent Workspace Frontend: separate renderer PID, hide/show ACK verified\n")
      // Isolated startup verification: use the same allocation/close path as
      // the vendor panel, with a real backend-owned conversation.
      const boot = await sendChat({ method: "bootstrap" })
      if (boot.error || !object(boot.value) || !Array.isArray(boot.value.conversations))
        throw error("workspace_frontend", "Cannot resolve surface fixture")
      let conversationId = boot.value.conversations.find(row => object(row) && typeof row.id === "string")?.id
      if (!conversationId && typeof boot.value.newChatRepositoryPath === "string") {
        const created = await sendChat({ method: "create", repositoryPath: boot.value.newChatRepositoryPath,
          intentId: randomUUID(), select: false })
        if (created.error || !object(created.value) || typeof created.value.id !== "string")
          throw error("workspace_frontend", "Cannot create isolated surface fixture")
        conversationId = created.value.id
      }
      if (typeof conversationId !== "string" || !chatSurfaceOwner)
        throw error("workspace_frontend", "No surface fixture conversation")
      const surfaceId = "frontend-startup-probe"
      const allocation = await chatSurfaceOwner.openSurface({ surfaceId, slotId: surfaceId,
        conversationId, kind: "vendor" })
      try {
        const childGuest = await chatSurfaceOwner.readyGuest(surfaceId)
        const childUrl = new URL(allocation.src)
        const context = await childGuest.executeJavaScript("window.hhChatSurface.context()")
        if (childUrl.origin === frontend.origin || childUrl.origin === new URL(chatUrl).origin
          || context.conversationId !== conversationId || childGuest.getOSProcessId() === guest.getOSProcessId())
          throw error("workspace_frontend", "Spawned surface identity mismatch")
        if (await childGuest.executeJavaScript("typeof window.desktopNative.requestChat") !== "undefined")
          throw error("workspace_frontend", "Spawned surface must use HTTP for domain calls")
        await childGuest.executeJavaScript(`(async () => {
          const actual = () => !!document.querySelector(".hh-chat-container");
          if (!actual()) await new Promise((done, reject) => {
            const observer = new MutationObserver(() => {
              if (actual()) { clearTimeout(timer); observer.disconnect(); done(); }
            });
            const timer = setTimeout(() => { observer.disconnect(); reject(Error("Child ChatContainer not mounted")); }, 10000);
            observer.observe(document.getElementById("root"), {childList:true,subtree:true});
          });
        })()`)
      } finally { await chatSurfaceOwner.closeSurface(surfaceId) }
      const stillListening = await fetch(allocation.src, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)
      if (stillListening) throw error("workspace_frontend", "Closed surface process still listens")
      process.stdout.write("Workspace Frontend: conversation child HTTP process, native view, release verified\n")
    }
  }
  // The supervisor must not announce a successful startup until the actual
  // Electron Host has loaded the renderer supplied by Chat.
  if (process.argv.includes("--supervised-desktop"))
    process.stdout.write(JSON.stringify({ type: "desktop_control_ready", url: chatUrl }) + "\n")
  if (process.argv.includes("--startup-check")) app.quit()
}

/** Public Electron Host entrypoint. Compose owners; never place feature lifecycle in the boot shim. */
export function startDesktopHost(): void {
  // Electron can be launched directly from Explorer, tests or an installed
  // shortcut, bypassing scripts/start.mjs. Relauch exactly once into the
  // native kill-on-close Job so *all* Host children (including extension forks)
  // belong to an owner even when the visible window is never opened.
  if (process.platform === "win32" && process.env.HH_CLI_JOB_BOUND !== "1") {
    // Explorer/Start-menu launchers create a GUI process with no valid stderr
    // handle. Inheriting that handle into the native Job Owner can make its
    // CreateProcessW fail after this bootstrap has already exited successfully.
    // Give Job Owner real, inheritable std handles and preserve its errors
    // outside the short-lived initial Electron process.
    const launchLog = resolve(profile, "desktop-launch-errors.log")
    const diagnostic = openSync(launchLog, "a")
    let supervisor: ReturnType<typeof spawn>
    try {
      supervisor = spawn(desktopJobOwner(root),
        ["--", process.execPath, ...process.argv.slice(1)],
        { cwd: root, env: { ...process.env,
          ...(workspaceFrontendUrl !== undefined ? { HH_WORKSPACE_FRONTEND_URL: workspaceFrontendUrl } : {}),
          ...(workspaceFrontendControlToken !== undefined ? { HH_WORKSPACE_FRONTEND_CONTROL_TOKEN: workspaceFrontendControlToken } : {}),
          ...(extensionHostToken ? { HH_CHAT_EXTENSION_HOST_TOKEN: extensionHostToken } : {}),
          ...(hostRuntimeUrl && hostRuntimeToken ? { HH_HOST_RUNTIME_URL: hostRuntimeUrl, HH_HOST_RUNTIME_TOKEN: hostRuntimeToken } : {}) },
          windowsHide: true, detached: true,
          stdio: ["ignore", "ignore", diagnostic] })
    } finally { closeSync(diagnostic) }
    supervisor.once("error", cause => { report(cause, "job_owner_start"); app.exit(1) })
    supervisor.once("spawn", () => { supervisor.unref(); app.exit(0) })
    return
  }
  app.on("before-quit", shutdown.onBeforeQuit)
  void app.whenReady().then(run).catch(cause => {
    exitCode = 1
    report(cause, "main")
    app.quit()
  })
}

// This Public module is the Electron main bundle entrypoint. Start exactly
// once when the module executes, including when another Electron entry
// explicitly requires dist/main.cjs (the panel test and installed launcher).
startDesktopHost()
