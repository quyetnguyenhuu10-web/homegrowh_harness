export type ExtensionSurface = { id: string; handle: string; url: string }
export type ExtensionSurfaceKind = "webview" | "webcontentsview"
export type ExtensionSurfaceBounds = { x: number; y: number; width: number; height: number; visible: boolean }
export type ExtensionBrowserState = {
  handle:string; url:string; title:string; faviconUrl:string|null; loading:boolean;
  canGoBack:boolean; canGoForward:boolean; error?:string
}
export type ExtensionInfo = { id: string; title: string; icon: string }
export type ExtensionCatalogEntry = ExtensionInfo & {installed:boolean;version?:string;description?:string;location?:string;operations?:string[]}
export type ExtensionOpenContext = { id: string; repositoryPath?: string; conversationId?: string; query?: string }
export function extensionBusinessRequest(value:unknown): {id:string;endpoint:string;input:unknown} {
  if(!record(value)||!id(value.id)||!id(value.endpoint)||Object.keys(value).length!==3||!("input" in value))
    throw Error("Invalid declared extension business request")
  return {id:value.id,endpoint:value.endpoint,input:value.input}
}
export function extensionPageId(value:unknown):string {
  if(typeof value!=="string"||!value.trim()||value.length>512||/[\u0000-\u001f\u007f]/.test(value))
    throw Error("Invalid extension page identity")
  return value
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value)
export function extensionHandle(value: unknown): string {
  if (!id(value)) throw Error("Invalid local extension surface handle")
  return value
}
export function extensionUrl(value: unknown): string {
  if (typeof value !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}(?:[/?]|$)/.test(value) ||
    /[\\\u0000-\u0020\u007f]/.test(value)) throw Error("Extension URL must use an explicit loopback origin")
  const url=new URL(value)
  if(url.hostname!=="127.0.0.1"||url.username||url.password||url.hash||!url.port) throw Error("Invalid extension URL")
  return value
}
export function extensionSurface(value: unknown): ExtensionSurface {
  if(!record(value)||!id(value.id)||Object.keys(value).length!==3)throw Error("Invalid local extension surface")
  return {id:value.id,handle:extensionHandle(value.handle),url:extensionUrl(value.url)}
}
export function extensionList(value: unknown): ExtensionInfo[] {
  if(!Array.isArray(value))throw Error("Invalid extension list")
  const seen=new Set<string>()
  return value.map(entry=>{
    if(!record(entry)||!id(entry.id)||typeof entry.title!=="string"||!entry.title.trim()||seen.has(entry.id))throw Error("Invalid extension info")
    seen.add(entry.id)
    return {id:entry.id,title:entry.title,icon:extensionUrl(entry.icon)}
  })
}
export function extensionCatalog(value:unknown):ExtensionCatalogEntry[] {
  if(!Array.isArray(value))throw Error("Invalid extension catalog")
  const seen=new Set<string>()
  return value.map(entry=>{
    if(!record(entry)||!id(entry.id)||typeof entry.title!=="string"||!entry.title.trim()||
      typeof entry.installed!=="boolean"||seen.has(entry.id))throw Error("Invalid extension catalog entry")
    seen.add(entry.id)
    const icon=entry.icon
    // Stopped applications have a cached SVG image, never executable markup.
    const cached=typeof icon==="string"&&icon.length<=350000&&/^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/.test(icon)
    const result:ExtensionCatalogEntry={id:entry.id,title:entry.title,icon:cached?icon:extensionUrl(icon),installed:entry.installed}
    for(const key of ["version","description","location"] as const) {
      if(entry[key]!==undefined){if(typeof entry[key]!=="string"||entry[key].length>8192)throw Error("Invalid extension catalog metadata");result[key]=entry[key]}
    }
    if(entry.operations!==undefined){
      if(!Array.isArray(entry.operations)||!entry.operations.every(id))throw Error("Invalid extension catalog operations")
      result.operations=[...new Set(entry.operations)]
    }
    return result
  })
}
export function extensionOpenContext(value:unknown):ExtensionOpenContext {
  if(!record(value)||!id(value.id)||Object.keys(value).some(key=>!["id","repositoryPath","conversationId","query"].includes(key)))throw Error("Invalid extension open context")
  const result:ExtensionOpenContext={id:value.id}
  for(const key of ["repositoryPath","conversationId","query"] as const) {
    const field=value[key]
    if(field!==undefined){if(typeof field!=="string"||field.length>8192)throw Error("Invalid extension context field");result[key]=field}
  }
  return result
}
export function extensionSurfaceBounds(value: unknown): ExtensionSurfaceBounds {
  if (!record(value) || Object.keys(value).length !== 5 || typeof value.visible !== "boolean") throw Error("Invalid extension surface geometry")
  const { x, y, width, height, visible } = value
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" ||
    typeof height !== "number" || ![x,y,width,height].every(Number.isFinite) || width < 0 || height < 0) throw Error("Invalid extension surface geometry")
  return { x, y, width, height, visible }
}
export function extensionSurfaceAllows(origin: string, raw: string): boolean {
  try { const url = new URL(raw); return url.origin === origin && url.protocol === "http:" && !url.username && !url.password }
  catch { return false }
}

/** The provider declares an exact capability URL by placing it in its own
 * iframe. A general loopback origin, prefix or a regular Chat page is not
 * an eligible child surface. The server additionally authenticates its cap. */
export function extensionChatChildUrl(id:string, raw:unknown):string|undefined {
  if(id!=="codex-gateway"&&id!=="antigravity")return
  if(typeof raw!=="string"||
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/index\.html\?hh_chat_surface=[a-f0-9]{64}&cap=[a-f0-9]{64}$/.test(raw))return
  try {
    if(new URL(extensionUrl(raw)).href===raw)return raw
  } catch { /* malformed port or authority */ }
}

export type VendorIntent={action:"open"|"close";conversationId:string}|{action:"create";repositoryPath:string}
/** Browser start/search uses a page-local navigation intent, not a popup. */
export function extensionBrowserIntent(id:string,documentUrl:string,raw:string):string|undefined {
  if(id!=="browser")return
  try{
    const page=new URL(documentUrl),url=new URL(raw)
    if(!/^\/[a-f0-9]{48}\/panel\.html$/.test(page.pathname)||
      !extensionSurfaceAllows(page.origin,raw)||url.hash||
      url.pathname!==page.pathname.replace(/panel\.html$/,"navigate/intent")||
      [...url.searchParams].length!==1)return
    const query=url.searchParams.get("query")?.trim()
    if(query&&query.length<=8192&&!/[\u0000-\u001f\u007f]/.test(query))return query
  }catch{/* invalid intent */}
}
/** UI-only navigation on the exact private page capability, not a backend
 * callback. No arbitrary navigation, duplicate fields or foreign page keys. */
export function extensionVendorIntent(id:string,documentUrl:string,raw:string):VendorIntent|undefined {
  if(id!=="codex-gateway"&&id!=="antigravity")return
  try{
    const page=new URL(documentUrl),url=new URL(raw)
    if(!/^\/[a-f0-9]{48}\/panel\.html$/.test(page.pathname)||
      !extensionSurfaceAllows(page.origin,raw)||url.hash||
      url.pathname!==page.pathname.replace(/panel\.html$/,"chat/intent")||
      [...url.searchParams].length!==2)return
    const action=url.searchParams.get("action")
    if(action==="open"||action==="close"){
      const conversationId=url.searchParams.get("conversationId")
      if(conversationId&&conversationId.length<=160&&/^[a-zA-Z0-9_-]+$/.test(conversationId))return {action,conversationId}
    }
    if(action==="create"){
      const repositoryPath=url.searchParams.get("repositoryPath")
      if(repositoryPath&&repositoryPath.length<=8192&&!/[\u0000-\u001f\u007f]/.test(repositoryPath))return {action,repositoryPath}
    }
  }catch{/* invalid URL */}
}
