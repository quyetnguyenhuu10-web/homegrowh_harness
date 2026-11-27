import { WebContentsView, session, type BrowserWindow, type WebContents, type Session, type WebFrameMain,
  type WebPreferences } from "electron"
import { randomUUID } from "node:crypto"
import { extensionHandle, extensionSurfaceAllows, extensionUrl, extensionPageId, extensionChatChildUrl,
  extensionSurfaceBounds, extensionVendorIntent, extensionBrowserIntent, type VendorIntent, type ExtensionSurface, type ExtensionSurfaceKind, type ExtensionSurfaceBounds,
  type ExtensionBrowserState } from "../../renderer/src/extension_surface.contract.js"
type Surface = {
  document: ExtensionSurface & {pageId:string}; partition: string; session: Session; kind: ExtensionSurfaceKind
  attached: boolean; guest?: WebContents; view?: WebContentsView; ready: Promise<void>
  browser?: WebContentsView; bounds?: ExtensionSurfaceBounds
  browserState?:ExtensionBrowserState
  resolve(): void; reject(cause: unknown): void; timer: ReturnType<typeof setTimeout>
}

/** Desktop main owns the renderer surface and its local handle.
 * Only authenticated backend URLs enter this table, never a URL
 * supplied by the renderer. App page identity stays in main. */
export function createExtensionSurfaceOwner(window: BrowserWindow, deps: {
  kindOf(id:string):ExtensionSurfaceKind
  closePage(id:string,pageId:string):Promise<void>
  publishBrowser?(state:ExtensionBrowserState):void
  authorizeChatChild?(id:string,pageId:string,url:string):boolean
  verifyChatChild?(id:string,pageId:string,url:string):Promise<boolean>
  vendorIntent?(id:string,pageId:string,intent:VendorIntent):Promise<void>
  browserNavigate?(pageId:string,query:string):Promise<string>
  report(cause: unknown): void
}) {
  const documents = new Map<string, ExtensionSurface & {pageId:string}>()
  const surfaces = new Map<string, Surface>()
  let epoch = 0
  const closing = new Map<string, Promise<void>>()
  const destroyed = new Set<string>()
  const closeGuest = async (guest: WebContents) => {
    if (guest.isDestroyed()) return
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>{
        guest.removeListener("destroyed",done)
        reject(Error("Extension guest destruction was not confirmed"))
      },5000)
      const done=()=>{clearTimeout(timer);resolve()}
      guest.once("destroyed",done)
      try{guest.close({waitForBeforeUnload:false})}
      catch(cause){clearTimeout(timer);guest.removeListener("destroyed",done);reject(cause)}
    })
  }
  const destroy = async (surface: Surface) => {
    clearTimeout(surface.timer)
    surface.reject(Error("Extension surface disposed"))
    if (surface.view && !window.isDestroyed()) window.contentView.removeChildView(surface.view)
    if(surface.browser && !window.isDestroyed()) window.contentView.removeChildView(surface.browser)
    const guests=[surface.guest,surface.browser?.webContents].filter((v):v is WebContents=>!!v)
    const results=await Promise.allSettled(guests.map(closeGuest))
    const errors=results.flatMap(result=>result.status==="rejected"?[result.reason]:[])
    if(errors.length)throw new AggregateError(errors,"Extension guest cleanup failed")
  }
  const close = (raw: unknown): Promise<void> => {
    const identity = extensionHandle(raw)
    const pending = closing.get(identity)
    if (pending) return pending
    const doc = documents.get(identity)
    if (!doc) return destroyed.has(identity)?Promise.resolve():Promise.reject(Error("Unknown extension surface"))
    const surface = surfaces.get(identity)
    // Keep the guest reference until destruction succeeds, including retries.
    const task = Promise.resolve().then(async()=>{
      // Do not retire the remote page until the local guest is destroyed.
      if(surface)await destroy(surface)
      surfaces.delete(identity)
      await deps.closePage(doc.id,doc.pageId)
      documents.delete(identity)
      destroyed.add(identity)
      if(destroyed.size>256)destroyed.delete(destroyed.values().next().value!)
    }).finally(() => closing.delete(identity))
    closing.set(identity, task)
    return task
  }
  const fail = (surface: Surface, cause: unknown) => {
    if (surfaces.get(surface.document.handle) !== surface || closing.has(surface.document.handle)) return
    surface.reject(cause)
    deps.report(cause)
    void close(surface.document.handle).catch(deps.report)
  }
  const configureGuest = (surface: Surface, guest: WebContents) => {
    surface.guest = guest
    const origin=new URL(surface.document.url).origin
    const child=(raw:unknown)=>extensionChatChildUrl(surface.document.id,raw)
    // Only direct provider iframes may opt into an independent HTTP Chat
    // document. Neither the provider nor its child may navigate the outer
    // guest to that origin or attach an Electron guest of its own.
    const navigationAllowed=(url:string,main:boolean,frame:WebFrameMain|null,initiator?:WebFrameMain|null)=>{
      if(main)return extensionSurfaceAllows(origin,url)
      if(frame?.parent!==guest.mainFrame)return extensionSurfaceAllows(origin,url)&&!child(frame?.url)
      if(child(url))return initiator===guest.mainFrame||child(frame.url)===url
      if(child(frame.url))return false
      return extensionSurfaceAllows(origin,url)
    }
    guest.setWindowOpenHandler(details => { if(surface.document.id==="browser") void openBrowser(surface,details.url).catch(deps.report); return {action:"deny"} })
    guest.on("will-navigate", (event, url) => {
      const browserQuery=extensionBrowserIntent(surface.document.id,surface.document.url,url)
      if(browserQuery){
        event.preventDefault()
        if(event.initiator!==guest.mainFrame||guest.mainFrame.url!==surface.document.url||
          surfaces.get(surface.document.handle)!==surface||closing.has(surface.document.handle))return
        void (async()=>{
          if(!deps.browserNavigate)throw Error("Browser navigation endpoint unavailable")
          const target=await deps.browserNavigate(surface.document.pageId,browserQuery)
          await openBrowser(surface,target)
        })().catch(deps.report)
        return
      }
      const intent=extensionVendorIntent(surface.document.id,surface.document.url,url)
      if(intent){
        event.preventDefault()
        if(event.initiator!==guest.mainFrame||guest.mainFrame.url!==surface.document.url||
          surfaces.get(surface.document.handle)!==surface||closing.has(surface.document.handle))return
        void deps.vendorIntent?.(surface.document.id,surface.document.pageId,intent).catch(deps.report)
        return
      }
      if (!extensionSurfaceAllows(origin,url)) event.preventDefault()
    })
    guest.on("will-redirect", event => { if(!navigationAllowed(event.url,event.isMainFrame,event.frame,event.initiator))event.preventDefault() })
    guest.on("will-frame-navigate", event => { if(!navigationAllowed(event.url,event.isMainFrame,event.frame,event.initiator))event.preventDefault() })
    guest.on("did-finish-load", () => {
      if (!extensionSurfaceAllows(new URL(surface.document.url).origin,guest.getURL())) {
        fail(surface,Error("Extension document escaped its origin")); return
      }
      clearTimeout(surface.timer)
      surface.resolve()
    })
    guest.on("did-fail-load", (_event, code, description, _url, main) => {
      if (main && code !== -3) fail(surface,Error("Extension document load failed: "+description))
    })
    guest.on("render-process-gone", (_event, details) => fail(surface,Error("Extension renderer exited: "+details.reason)))
    guest.once("destroyed", () => fail(surface,Error("Extension renderer destroyed")))
  }
  const get = (raw: unknown) => {
    const surface = surfaces.get(extensionHandle(raw))
    if (!surface) throw Error("Unknown extension surface")
    return surface
  }
  const project = (surface: Surface, rect: ExtensionSurfaceBounds) => {
    surface.bounds=rect
    const zoom=window.webContents.getZoomFactor(), content=window.getContentBounds()
    const left=Math.max(0,Math.min(content.width,Math.ceil(rect.x*zoom)))
    const top=Math.max(0,Math.min(content.height,Math.ceil(rect.y*zoom)))
    const right=Math.max(left,Math.min(content.width,Math.floor((rect.x+rect.width)*zoom)))
    const bottom=Math.max(top,Math.min(content.height,Math.floor((rect.y+rect.height)*zoom)))
    const visible=rect.visible && right>left && bottom>top
    const target=surface.browser??surface.view
    if(surface.browser)surface.view?.setVisible(false)
    if(target){
      if(!visible)target.setVisible(false)
      if(right>left && bottom>top){
        target.setBounds({x:left,y:top,width:right-left,height:bottom-top})
      }
      if(visible)target.setVisible(true)
    }
  }
  const browserAllows=(raw:string)=>{
    try{
      const url=new URL(raw)
      return ["http:","https:"].includes(url.protocol)&&!url.username&&!url.password&&
        ![...documents.values()].some(doc=>new URL(doc.url).origin===url.origin)&&
        !["localhost","127.0.0.1","[::1]"].includes(url.hostname)&&!url.hostname.endsWith(".localhost")&&
        !url.hostname.startsWith("127.")
    }catch{return false}
  }
  const updateBrowser=(surface:Surface,patch:Partial<ExtensionBrowserState>={})=>{
    const guest=surface.browser?.webContents
    if(!guest||guest.isDestroyed()||closing.has(surface.document.handle))return
    const previous=surface.browserState
    const state:ExtensionBrowserState={
      handle:surface.document.handle,url:guest.getURL()||previous?.url||"",
      title:guest.getTitle()||previous?.title||"",faviconUrl:previous?.faviconUrl??null,
      loading:guest.isLoadingMainFrame(),canGoBack:guest.navigationHistory.canGoBack(),
      canGoForward:guest.navigationHistory.canGoForward(),...patch
    }
    surface.browserState=state
    deps.publishBrowser?.(state)
  }
  const openBrowser=async(surface:Surface,url:string)=>{
    if(surface.document.id!=="browser"||!browserAllows(url)||surfaces.get(surface.document.handle)!==surface||closing.has(surface.document.handle))
      throw Error("Browser navigation is not authorized")
    if(!surface.browser){
      // The original Browser profile is independent from authenticated app
      // origins; retain its cookies/history across keyed browser tabs.
      const partition="persist:hh-browser", isolated=session.fromPartition(partition)
      isolated.setPermissionRequestHandler((_sender,_permission,done)=>done(false))
      isolated.setPermissionCheckHandler(()=>false)
      isolated.webRequest.onBeforeRequest((details,done)=>done({cancel:!browserAllows(details.url)}))
      const view=new WebContentsView({webPreferences:{partition,contextIsolation:true,sandbox:true,nodeIntegration:false,
        webSecurity:true,allowRunningInsecureContent:false,webviewTag:false}})
      surface.browser=view
      const guest=view.webContents
      guest.setWindowOpenHandler(details=>{void openBrowser(surface,details.url).catch(deps.report);return {action:"deny"}})
      guest.on("will-navigate",(event,target)=>{if(!browserAllows(target))event.preventDefault()})
      guest.on("will-redirect",(event,target)=>{if(!browserAllows(target))event.preventDefault()})
      guest.on("render-process-gone",(_event,details)=>fail(surface,Error("Browser renderer exited: "+details.reason)))
      guest.on("did-start-navigation",(_event,target,isInPlace,isMainFrame)=>{
        if(isMainFrame&&!isInPlace)updateBrowser(surface,{url:target,title:"",faviconUrl:null,loading:true,error:undefined})
      })
      guest.on("did-navigate",(_event,target)=>updateBrowser(surface,{url:target}))
      guest.on("did-navigate-in-page",(_event,target,isMainFrame)=>{if(isMainFrame)updateBrowser(surface,{url:target})})
      guest.on("page-title-updated",(_event,title)=>updateBrowser(surface,{title}))
      guest.on("page-favicon-updated",(_event,favicons)=>updateBrowser(surface,{faviconUrl:favicons.find(browserAllows)??null}))
      guest.on("did-finish-load",()=>updateBrowser(surface,{loading:false}))
      guest.on("did-stop-loading",()=>updateBrowser(surface,{loading:false}))
      guest.on("did-fail-load",(_event,code,description,target,main)=>{
        if(main&&code!==-3)updateBrowser(surface,{url:target,loading:false,error:description})
      })
      view.setVisible(false)
      window.contentView.addChildView(view)
      // The renderer now adds the Browser toolbar and publishes its content
      // rectangle. Do not cover the toolbar using the previous app bounds.
      surface.bounds=undefined
    }
    if(surfaces.get(surface.document.handle)!==surface)return
    updateBrowser(surface,{url,title:"",faviconUrl:null,loading:true,error:undefined})
    try {await surface.browser.webContents.loadURL(url)}
    catch(cause) {
      if(!closing.has(surface.document.handle)&&surface.browserState?.url===url)
        updateBrowser(surface,{loading:false,error:cause instanceof Error?cause.message:String(cause)})
      throw cause
    }
  }
  return {
    epoch: () => epoch,
    async accept(id: string, raw: unknown, expectedEpoch: number) {
      if (!raw || typeof raw !== "object" || !("pageId" in raw)) throw Error("Missing extension page identity")
      const pageId=extensionPageId(raw.pageId)
      try {
        if(!("url" in raw))throw Error("Missing extension URL")
        const url=extensionUrl(raw.url)
        if(expectedEpoch!==epoch)throw Error("Extension open superseded by Host navigation")
        const doc={id,handle:randomUUID(),url}
        documents.set(doc.handle,{...doc,pageId})
        return doc
      } catch(cause) {
        try { await deps.closePage(id,pageId) }
        catch(closeCause) { throw new AggregateError([cause,closeCause],"Extension open compensation failed") }
        throw cause
      }
    },
    allocate(raw: unknown) {
      const identity = extensionHandle(raw)
      const doc = documents.get(identity)
      if (!doc || closing.has(identity) || surfaces.has(identity))
        throw Error("Extension surface is not authorized")
      const kind=deps.kindOf(doc.id)
      if(kind!=="webview"&&kind!=="webcontentsview")throw Error("Invalid Desktop embedding mode")
      const partition = "hh-extension-"+randomUUID()
      const isolated = session.fromPartition(partition)
      isolated.setPermissionRequestHandler((_sender,_permission,done) => done(false))
      isolated.setPermissionCheckHandler(() => false)
      let resolve!: () => void, reject!: (cause: unknown) => void
      const ready = new Promise<void>((yes,no) => {resolve=yes;reject=no})
      void ready.catch(() => undefined)
      const surface: Surface = {document:doc,partition,session:isolated,kind,attached:false,ready,resolve,reject,
        timer:setTimeout(() => fail(surface,Error("Extension surface ready deadline exceeded")),15000)}
      surfaces.set(identity,surface)
      const origin=new URL(doc.url).origin
      isolated.webRequest.onBeforeRequest((details,done)=>{
        try {
          const frame=details.frame,guest=surface.guest
          const child=extensionChatChildUrl(doc.id,details.url)
          const frameChild=extensionChatChildUrl(doc.id,frame?.url)
          const direct=!!guest&&frame?.parent===guest.mainFrame
          // No origin-wide allowlist: each child is admitted on a frame GET,
          // then only requests made by that exact child document can use it.
          if(child&&direct&&details.resourceType==="subFrame"&&details.method==="GET"){
            if(closing.has(identity)||!deps.verifyChatChild){done({cancel:true});return}
            void deps.verifyChatChild(doc.id,doc.pageId,child).then(verified=>{
              done({cancel:!verified||closing.has(identity)||surfaces.get(identity)!==surface||
                !deps.authorizeChatChild?.(doc.id,doc.pageId,child)})
            },()=>done({cancel:true}))
            return
          }
          if(frameChild){
            done({cancel:!direct||closing.has(identity)||!deps.authorizeChatChild?.(doc.id,doc.pageId,frameChild)||
              details.resourceType==="mainFrame"||details.resourceType==="subFrame"||
              !extensionSurfaceAllows(new URL(frameChild).origin,details.url)})
            return
          }
          done({cancel:!extensionSurfaceAllows(origin,details.url)})
        }catch{done({cancel:true})}
      })
      try {
        if (kind === "webcontentsview") {
          const view = new WebContentsView({webPreferences:{partition,contextIsolation:true,sandbox:true,
            nodeIntegration:false,webSecurity:true,allowRunningInsecureContent:false,webviewTag:false}})
          surface.view=view
          configureGuest(surface,view.webContents)
          view.setVisible(false)
          window.contentView.addChildView(view)
          surface.attached=true
          void view.webContents.loadURL(doc.url).catch(cause => fail(surface,cause))
        }
        return {src:doc.url,partition,kind}
      } catch(cause) { fail(surface,cause); throw cause }
    },
    authorizeWebview(preferences: WebPreferences, params: {partition?:string;src?:string}): "allow"|"deny"|"other" {
      if (!params.partition?.startsWith("hh-extension-")) return "other"
      const surface=[...surfaces.values()].find(s=>s.partition===params.partition)
      if (!surface || surface.kind!=="webview" || surface.attached || surface.document.url!==params.src) return "deny"
      surface.attached=true
      delete preferences.preload
      Object.assign(preferences,{contextIsolation:true,sandbox:true,nodeIntegration:false,
        nodeIntegrationInSubFrames:false,webSecurity:true,allowRunningInsecureContent:false,webviewTag:false})
      return "allow"
    },
    bindWebview(guest: WebContents) {
      const surface=[...surfaces.values()].find(s=>s.kind==="webview" && s.session===guest.session)
      if (!surface) return false
      if (!surface.attached || surface.guest) {guest.close({waitForBeforeUnload:false});return true}
      configureGuest(surface,guest)
      return true
    },
    async awaitReady(raw:unknown) {await get(raw).ready;return true},
    geometry(raw:unknown, bounds:unknown) {
      const surface=get(raw), rect=extensionSurfaceBounds(bounds)
      project(surface,rect)
      return true
    },
    async browserAction(raw:unknown,action:unknown,url?:unknown) {
      const surface=get(raw),guest=surface.browser?.webContents
      if(surface.document.id!=="browser"||closing.has(surface.document.handle))
        throw Error("No authorized browser page")
      if(action==="navigate"){
        if(typeof url!=="string")throw Error("Missing browser URL")
        await openBrowser(surface,url)
        return true
      }
      if(!guest||guest.isDestroyed())throw Error("No authorized browser page")
      switch(action){
        case "back":if(guest.navigationHistory.canGoBack())guest.navigationHistory.goBack();break
        case "forward":if(guest.navigationHistory.canGoForward())guest.navigationHistory.goForward();break
        case "reload":guest.reload();break
        default:throw Error("Unknown browser navigation action")
      }
      return true
    },
    close,
    pageId(raw:unknown,id:string){
      const handle=extensionHandle(raw),doc=documents.get(handle)
      if(!doc||doc.id!==id||closing.has(handle))throw Error("Invalid extension page scope")
      return doc.pageId
    },
    pageIds:(id:string)=>[...documents.values()].filter(doc=>doc.id===id&&!closing.has(doc.handle)).map(doc=>doc.pageId),
    handleForPage:(id:string,pageId:string)=>[...documents.values()].find(doc=>doc.id===id&&doc.pageId===pageId&&!closing.has(doc.handle))?.handle,
    async closeExtension(id:string){
      const results=await Promise.allSettled([...documents.values()].filter(doc=>doc.id===id).map(doc=>close(doc.handle)))
      const errors=results.flatMap(result=>result.status==="rejected"?[result.reason]:[])
      if(errors.length)throw new AggregateError(errors,"Extension page cleanup failed")
    },
    async clear() {
      ++epoch
      const results=await Promise.allSettled([...documents.values()].map(doc=>close(doc.handle)))
      const errors=results.flatMap(result=>result.status==="rejected"?[result.reason]:[])
      if(errors.length) throw new AggregateError(errors,"Extension surface cleanup failed")
    },
  }
}
