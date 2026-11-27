import { extensionIcon } from "./extension_icon.shared_leaf.js"
export { extensionIcon } from "./extension_icon.shared_leaf.js"
import { extensionList, extensionCatalog, extensionSurface, type ExtensionInfo, type ExtensionCatalogEntry, type ExtensionOpenContext, type ExtensionSurface } from "./extension_surface.contract.js"
import { EXTENSION_STORE_ID,type WorkspaceSurfaceViews, type WorkspaceCompositionPorts } from "./extension_workspace.contract.js"
import { originalCatalogOrder, originalIcon, originalLifecycle, originalTabMode } from "./extension_presentation.shared_leaf.js"

type Response = {value:unknown;error:null}|{value:null;error:{message:string}}
type Port = {list():Promise<Response>;open(context:ExtensionOpenContext):Promise<Response>;dispose(handle:string):Promise<void>;request?(id:string,endpoint:string,input:unknown):Promise<Response>;
  catalog?():Promise<Response>;install?(id:string):Promise<Response>;uninstall?(id:string):Promise<Response>;
  selectVendor?(handle:string,id:string,conversationId:string):Promise<Response>;
  repository?(id:string,conversationId:string|null,repositoryPath:string|null):Promise<Response>}
const node=<T extends keyof HTMLElementTagNameMap>(tag:T,css?:string):HTMLElementTagNameMap[T]=>{
  const element=document.createElement(tag);if(css)element.className=css;return element
}

// Desktop UI policy only: titles and icon URLs come exclusively from /info.
// All extensions have ordinary local tabs; browser, terminal and file can use
// multiple independent documents. No remote lifecycle or capability metadata.
const independent=(id:string)=>originalTabMode(id)==="independent"
export function createExtensionWorkspace(
  port:Port, contributions:WorkspaceSurfaceViews,
  copyRaw:(raw:string)=>Promise<void>, changed:((entries:ExtensionInfo[])=>void)|undefined,
  searchHistory:{list():Promise<string[]>;remember(query:string):Promise<string[]>}|undefined,
  owners:WorkspaceCompositionPorts,
) {
  const content=document.getElementById("hh-extension-content")!
  const rail=document.getElementById("hh-extension-rail")!
  const notices=owners.createNotifications(content,copyRaw)
  let view=document.getElementById("hh-extension-view")!
  let entries:ExtensionInfo[]=[], catalogEntries:ExtensionCatalogEntry[]=[], active:string|null=null, desired:string|null=null, catalogChosen=false
  let conversationId="", repositoryPath:string|undefined, revision=0, contextRevision=0, disposed=false
  let pending=Promise.resolve()
  const contextTasks=new Map<string,Promise<void>>()
  const appliedContexts=new Map<string,number>()
  const report=(cause:unknown)=>notices.show(cause)
  const catalog = node("section", "extension-catalog")
  catalog.id = "hh-extension-catalog"; catalog.hidden = true
  const header = node("header", "extension-catalog-header")
  const heading = node("h2")
  heading.textContent = "Tiện Ích Mở Rộng"
  const headerActions = node("div", "extension-header-actions")
  const refresh = node("button", "extension-icon-button")
  refresh.type = "button"; refresh.title = "Làm mới tiện ích"
  refresh.setAttribute("aria-label", "Làm mới tiện ích")
  refresh.append(extensionIcon("refresh"))
  const more = node("div", "extension-header-more")
  const moreButton = node("button", "extension-icon-button")
  moreButton.type = "button"; moreButton.textContent = "⋯"
  moreButton.title = "Tuỳ chọn"; moreButton.setAttribute("aria-expanded", "false")
  const moreMenu = node("div", "extension-more-menu")
  moreMenu.hidden = true
  const setMenu = (open: boolean, returnFocus = false) => {
    if (open) moreOverlay?.activate()
    const visible = open && (!moreOverlay || moreOverlay.isActive())
    moreMenu.hidden = !visible
    moreButton.setAttribute("aria-expanded", String(visible))
    if (!visible) moreOverlay?.deactivate()
    if (!visible && returnFocus && moreButton.isConnected) moreButton.focus()
  }
  const moreOverlay = owners.overlays?.register({
    id: "host:extension-catalog-menu", parentId: "host:right-panel",
    layer: owners.overlayLayers?.catalogMenu ?? 70, group: "host:right-panel-menu",
    onDismiss(reason) { setMenu(false, reason === "escape") },
  })
  const expandGroups = (opened: boolean) => {
    for (const group of groups) {
      group.items.dataset.expanded = String(opened)
      group.items.inert = !opened
      group.toggle.setAttribute("aria-expanded", String(opened))
    }
    setMenu(false)
  }
  for (const [name, expanded] of [["Mở rộng tất cả", true], ["Thu gọn tất cả", false]] as const) {
    const button = node("button")
    button.type = "button"; button.textContent = name
    button.addEventListener("click", () => expandGroups(expanded))
    moreMenu.append(button)
  }
  moreButton.addEventListener("click", () => setMenu(moreMenu.hidden === true))
  more.append(moreButton, moreMenu)
  headerActions.append(refresh, more)
  header.append(heading, headerActions)
  const searchRow = node("div", "extension-search-row")
  const search = node("input")
  search.type = "search"; search.placeholder = "Tìm kiếm tiện ích mở rộng"
  search.setAttribute("aria-label", "Tìm kiếm tiện ích mở rộng")
  searchRow.append(search)
  const body = node("div", "extension-catalog-body")
  const groups = (["installed", "recommended"] as const).map(kind => {
    const section = node("section", "extension-group")
    const toggle = node("button", "extension-group-heading")
    toggle.type = "button"; toggle.setAttribute("aria-expanded", "true")
    const chevron = extensionIcon("chevron")
    chevron.classList.add("extension-group-chevron")
    const title = node("span")
    title.textContent = kind === "installed" ? "Đã Cài Đặt" : "Đề Xuất"
    const count = node("span", "extension-group-count")
    toggle.append(chevron, title, count)
    const items = node("div", "extension-group-items")
    items.dataset.expanded = "true"
    section.append(toggle, items)
    body.append(section)
    toggle.addEventListener("click", () => {
      const opened = items.dataset.expanded !== "true"
      items.dataset.expanded = String(opened)
      items.inert = !opened
      toggle.setAttribute("aria-expanded", String(opened))
    })
    return { kind, items, count, toggle }
  })
  catalog.append(header, searchRow, body)
  content.prepend(catalog)
  view.hidden = true
  const catalogButton = node("button", "extension-catalog-toggle")
  catalogButton.type = "button"; catalogButton.title = "Extensions"
  catalogButton.setAttribute("aria-label", "Extensions")
  catalogButton.dataset.active = "false"
  catalogButton.setAttribute("aria-pressed", "false")
  catalogButton.append(extensionIcon("extensions"))
  const divider = node("div", "extension-rail-divider")
  const actions = node("div", "extension-rail-items")
  rail.append(catalogButton, divider, actions)
  const context=(id:string,query?:string):ExtensionOpenContext=>({id,...(conversationId?{conversationId}:{}),...(repositoryPath?{repositoryPath}:{}),...(query!==undefined?{query}:{})})
  const contextKey=(_id:string)=>"retained"
  const unwrap=(result:Response)=>{if(result.error)throw result.error;return result.value}
  const declares=(id:string,operation:string)=>catalogEntries.some(entry=>entry.id===id&&entry.installed&&entry.operations?.includes(operation))
  const syncContext=(id:string)=>{
    if(!port.repository||!declares(id,"repository_update")||appliedContexts.get(id)===contextRevision)return
    const mine=contextRevision,conversation=conversationId||null,repository=repositoryPath??null
    const previous=contextTasks.get(id)??Promise.resolve()
    const task=previous.catch(()=>undefined).then(async()=>{
      if(disposed||mine!==contextRevision||appliedContexts.get(id)===mine)return
      unwrap(await port.repository!(id,conversation,repository))
      if(mine===contextRevision)appliedContexts.set(id,mine)
    }).catch(cause=>{if(mine===contextRevision)report(cause)})
    contextTasks.set(id,task)
    void task.finally(()=>{if(contextTasks.get(id)===task)contextTasks.delete(id)})
    return task
  }
  let catalogSuppressed = false
  const visibility=(id:string|null,showHome=!catalogSuppressed)=>{
    const changed=(active!==null)!==(id!==null)
    active=id
    catalogSuppressed=!showHome
    catalog.hidden=id!==null||!catalogChosen||!showHome
    if(catalog.hidden)setMenu(false)
    catalogButton.dataset.active=String(!catalog.hidden);catalogButton.setAttribute("aria-pressed",String(!catalog.hidden))
    tabs.home.hidden=id!==null||!showHome||catalogChosen
    if(view.isConnected){view.hidden=id===null;view.inert=id===null}
    for(const button of actions.querySelectorAll<HTMLButtonElement>("button")){
      const selected=button.dataset.extensionId===id
      button.dataset.active=String(selected);button.setAttribute("aria-pressed",String(selected))
    }
    if(changed)window.dispatchEvent(new CustomEvent("hh:extension-view-changed",{detail:{active:id!==null}}))
  }
  const home=(show=true)=>{
    ++revision;desired=null;catalogChosen=false;contributions.park();visibility(null,show)
    if(show)tabs.select(null)
  }
  const showCatalog=()=>{
    ++revision;desired=null;catalogChosen=true;contributions.park();tabs.select(EXTENSION_STORE_ID);visibility(null,true)
    window.dispatchEvent(new Event("hh:extension-open-panel"))
  }
  const toggleCatalog=()=>{
    if(catalogChosen){home(false);window.dispatchEvent(new Event("hh:extension-close-panel"))}
    else showCatalog()
  }
  const openInstalled=async(id:string,expectedConversationId?:string,requestedKey?:number,query?:string,force=false)=>{
    if(disposed)throw Error("Extension workspace disposed")
    if(expectedConversationId!==undefined&&expectedConversationId!==conversationId)throw Error("Extension activation targets another conversation")
    if(!entries.some(entry=>entry.id===id))throw Error("Extension is not running")
    catalogChosen=false;desired=id;tabs.select(id,requestedKey)
    const tabKey=independent(id)?tabs.activeExtensionPage(id)?.key:undefined
    const mine=++revision, selection=contextRevision, scope=contextKey(id),openContext=context(id,query)
    const current=()=>!disposed&&mine===revision&&desired===id&&contextKey(id)===scope&&
      (expectedConversationId===undefined||conversationId===expectedConversationId&&selection===contextRevision)&&(tabKey===undefined||tabs.isActiveTab(tabKey))
    tabs.hidePages();window.dispatchEvent(new Event("hh:extension-open-panel"))
    if(!force&&contributions.current()===id&&contributions.currentKey()===tabKey&&contributions.contextOf(id,tabKey)===scope){
      visibility(id,true);return
    }
    const slot=document.createElement("section");slot.className="host-contributed-view";slot.id="hh-extension-loading"
    // The original Host cover belongs only to clearing the previous outlet.
    // Parking is now synchronous; never carry this cover into app opening or
    // document loading. The extension owns its own first-paint presentation.
    if(contributions.current()!==null){
      slot.classList.add("extension-loading")
      slot.dataset.phase="clearing"
      slot.setAttribute("role","status")
      slot.setAttribute("aria-live","polite")
      const loadingBody=node("div","extension-loading__body")
      const mark=node("div","extension-loading__mark")
      mark.append(extensionIcon("extensions"))
      const title=node("div","extension-loading__title")
      title.textContent=entries.find(e=>e.id===id)!.title
      const description=node("div","extension-loading__description")
      description.textContent="Đang chuyển tiện ích…"
      const lines=node("div","extension-loading__lines")
      for(let index=0;index<3;index++)lines.append(node("div","extension-loading__line"))
      loadingBody.append(mark,title,description,lines);slot.append(loadingBody)
      content.append(slot)
    }
    contributions.park()
    slot.replaceChildren();slot.classList.remove("extension-loading")
    slot.removeAttribute("role");slot.removeAttribute("aria-live");delete slot.dataset.phase
    slot.id="hh-extension-view"
    if(view.isConnected&&view.id==="hh-extension-view")view.remove()
    content.append(slot);view=slot;visibility(id,true)
    if(!force&&contributions.contextOf(id,tabKey)===scope){
      const retained=contributions.restore(id,slot,tabKey)
      if(retained){view=retained;visibility(id,true);return}
    }
    if(contributions.isRetained(id,tabKey))contributions.disposeRetained(id,tabKey)
    slot.setAttribute("aria-busy","true")
    let surface:ExtensionSurface|undefined
    try{
      surface=extensionSurface(unwrap(await port.open(openContext)))
      if(!current()){await port.dispose(surface.handle);slot.remove();if(expectedConversationId!==undefined)throw Error("Extension activation was superseded");return}
      // Readiness is an internal lifecycle marker, not a Host skeleton.
      slot.dataset.phase="mounting"
      await contributions.mount(id,surface,slot,{tabKey,lifecycle:originalLifecycle(id),context:scope})
      delete slot.dataset.phase
      if(declares(id,"repository_update")&&selection!==contextRevision){appliedContexts.delete(id);void syncContext(id)}
      slot.removeAttribute("aria-busy")
      if(!current()&&contributions.surfaceOf(id,tabKey)?.handle===surface.handle)contributions.disposeRetained(id,tabKey)
      if(current()&&query!==undefined&&tabKey!==undefined&&id!=="browser")
        window.dispatchEvent(new CustomEvent("hh:extension-tab-metadata",{detail:{extensionId:id,tabKey,title:query,loading:false}}))
    }catch(cause){
      if(surface&&!contributions.surfaceOf(id,tabKey))await port.dispose(surface.handle).catch(report)
      if(current()){slot.remove();home();throw cause}
      if(expectedConversationId!==undefined)throw cause
    }
  }
  const open=(id:string,key?:number,query?:string,force=false)=>void openInstalled(id,undefined,key,query,force).catch(report)
  const tabs=owners.createTabs({
    icon:extensionIcon,searchHistory,overlays:owners.overlays,overlayLayer:owners.overlayLayers?.tabSearchHistory,onHistoryError:report,
    open:(id,key)=>id===EXTENSION_STORE_ID?showCatalog():open(id,key),home:()=>{home();window.dispatchEvent(new Event("hh:extension-open-panel"))},
    refresh:()=>{void refreshCatalog()},close:id=>{
      if(desired===id||active===id)home(false)
      contributions.disposeRetained(id)
    },
    searchSubmit:(id,key,query)=>{
      if(id==="browser"&&contributions.navigateBrowser)
        void contributions.navigateBrowser(key,query).then(handled=>{if(!handled)open(id,key,query,true)}).catch(report)
      else open(id,key,query,true)
    },
    searchActivate:(id,key,query)=>open(id,key,query),
    searchClose:(id,key)=>{if(tabs.isActiveTab(key))++revision;contributions.disposeRetained(id,key)},
    pageActivated(){home(false);window.dispatchEvent(new CustomEvent("hh:extension-view-changed",{detail:{active:true}}));window.dispatchEvent(new Event("hh:extension-open-panel"))},
    lifecycleOf:id=>contributions.lifecycleOf(id)??originalLifecycle(id),tabModeOf:originalTabMode,
  })
  const renderCatalog=()=>{
    for(const group of groups){group.items.replaceChildren();group.count.textContent="0"}
    const normalize=(text:string)=>text.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase()
    const phrase=normalize(search.value)
    const matches=catalogEntries.filter(entry=>normalize([entry.id,entry.title,entry.description,entry.location].join(" ")).includes(phrase))
    for(const entry of matches){
      const group=groups.find(item=>item.kind===(entry.installed?"installed":"recommended"))!
      group.count.textContent=String(Number(group.count.textContent)+1)
      const article=node("article","extension-entry"),logo=node("div","extension-entry-icon")
      const mark=originalIcon(entry);logo.append(extensionIcon(mark.icon,mark.iconUrl))
      const info=node("div","extension-entry-information"),title=node("div","extension-entry-title"),name=node("span","extension-name")
      name.textContent=entry.title;title.append(name)
      if(entry.version){const version=node("span","extension-version");version.textContent="v"+entry.version;title.append(version)}
      const description=node("p","extension-entry-description");description.textContent=entry.description??""
      const footer=node("div","extension-entry-footer"),button=node("button","extension-install-button")
      button.type="button";button.textContent=entry.installed?"Gỡ cài đặt":"Cài đặt";button.dataset.installed=String(entry.installed)
      button.disabled=entry.installed?!port.uninstall:!port.install
      button.onclick=()=>{
        const operation=entry.installed?port.uninstall:port.install
        if(!operation||button.disabled)return
        button.disabled=true;button.setAttribute("aria-busy","true");button.textContent=entry.installed?"Đang gỡ…":"Đang cài…"
        const noticeId=notices.showStatus(`Đang ${entry.installed?"gỡ":"cài"} ${entry.title}…`,JSON.stringify({extensionId:entry.id,phase:"running"},null,2),"warning",true)
        pending=pending.catch(()=>undefined).then(async()=>{
          if(entry.installed){
            if(desired===entry.id||active===entry.id)showCatalog()
            contributions.disposeRetained(entry.id)
          }
          catalogEntries=originalCatalogOrder(extensionCatalog(unwrap(await operation(entry.id))))
          appliedContexts.delete(entry.id)
          entries=extensionList(unwrap(await port.list()))
          render();window.dispatchEvent(new Event("hh:extension-catalog-changed"))
          for(const item of entries)void syncContext(item.id)
          notices.clear(noticeId);notices.showStatus(entry.installed?"Đã gỡ "+entry.title:"Đã cài "+entry.title,JSON.stringify({extensionId:entry.id,phase:"completed"},null,2),"success")
        }).catch(cause=>{notices.clear(noticeId);button.disabled=false;button.removeAttribute("aria-busy");button.textContent=entry.installed?"Gỡ cài đặt":"Thử lại";report(cause)})
      }
      footer.append(button);info.append(title,description,footer);article.append(logo,info);group.items.append(article)
    }
  }
  refresh.onclick=()=>{void refreshCatalog()};search.oninput=renderCatalog;catalogButton.onclick=toggleCatalog
  const render=()=>{
    const byId=new Map(entries.map(entry=>[entry.id,entry]))
    const ordered=catalogEntries.flatMap(entry=>{const live=byId.get(entry.id);return live?[{...live,description:entry.description}]:[]})
    tabs.update(ordered);changed?.(ordered);actions.replaceChildren();renderCatalog()
    for(const entry of ordered){
      const button=document.createElement("button")
      button.type="button";button.className="host-contributed-action";button.dataset.extensionId=entry.id
      const mark=originalIcon(entry)
      button.title=entry.title;button.setAttribute("aria-label",entry.title);button.append(extensionIcon(mark.icon,mark.iconUrl))
      button.onclick=()=>{if(desired===entry.id){home(false);window.dispatchEvent(new Event("hh:extension-close-panel"))}else open(entry.id)}
      actions.append(button)
    }
    visibility(active)
  }
  const refreshCatalog=(strict=false)=>{
    pending=pending.catch(()=>undefined).then(async()=>{
      const [live,catalogResult]=await Promise.all([port.list(),port.catalog?.()])
      const next=extensionList(unwrap(live))
      const directory=catalogResult?extensionCatalog(unwrap(catalogResult)):next.map(entry=>({...entry,installed:true}))
      if(disposed)return
      for(const entry of entries)if(!next.some(item=>item.id===entry.id)){if(desired===entry.id)home();contributions.disposeRetained(entry.id);appliedContexts.delete(entry.id)}
      entries=next;catalogEntries=originalCatalogOrder(directory);render();window.dispatchEvent(new Event("hh:extension-catalog-changed"))
      for(const entry of entries)void syncContext(entry.id)
    }).catch(cause=>{report(cause);if(strict)throw cause})
    return pending
  }
  const expand=()=>tabs.reopen(), collapse=()=>home(false)
  window.addEventListener("hh:extension-expand",expand)
  window.addEventListener("hh:extension-collapse",collapse)
  void refreshCatalog()
  const activeVendorHandle=(id:string)=>{
    const surface=contributions.surfaceOf(id)
    return !disposed&&active===id&&desired===id&&entries.some(entry=>entry.id===id)&&
      contributions.current()===id&&contributions.currentSurface()?.handle===surface?.handle&&
      !view.hasAttribute("aria-busy")?surface?.handle:undefined
  }
  return {
    setConversation(id:string,draft?:string,repository?:string){
      const next=repository??draft
      if(id===conversationId&&next===repositoryPath)return
      conversationId=id;repositoryPath=next;++contextRevision
      for(const entry of entries)void syncContext(entry.id)
      window.dispatchEvent(new Event("hh:extension-context-changed"))
    },
    activeExtension:()=>active,
    activeVendorHandle,
    async selectVendor(id:string,selectedConversationId:string,expectedHandle?:string){
      const handle=activeVendorHandle(id)
      if(!handle||expectedHandle!==undefined&&handle!==expectedHandle||conversationId!==selectedConversationId||!port.selectVendor)
        throw Error("Vendor selection is no longer active")
      unwrap(await port.selectVendor(handle,id,selectedConversationId))
    },
    showCatalog,toggleCatalog,
    refreshCatalog,openInstalled,
    async toggleInstalled(id:string,expected?:string){if(desired===id){home(false);window.dispatchEvent(new Event("hh:extension-close-panel"))}else await openInstalled(id,expected)},
    async reloadInstalled(id:string){if(desired===id||active===id)await openInstalled(id,undefined,undefined,undefined,true);else contributions.disposeRetained(id)},
    async overviewSnapshot(id:string):Promise<unknown>{
      if(!port.request||!entries.some(entry=>entry.id===id)||!declares(id,"overview"))return undefined
      const mine=contextRevision
      const result=unwrap(await port.request(id,"overview",{conversationId:conversationId||null,repositoryPath:repositoryPath??null}))
      return mine===contextRevision?result:undefined
    },
    overviewIds:()=>entries.filter(entry=>declares(entry.id,"overview")).map(entry=>entry.id),
    openFromOverview(id:string){
      if(tabs.openNewPage(id))return Promise.resolve()
      if(desired===id){home(false);window.dispatchEvent(new Event("hh:extension-close-panel"));return Promise.resolve()}
      return openInstalled(id)
    },
    activateCurrentTab(_id:string){},
    registerPages:tabs.registerPages,openPage:tabs.openPage,updatePage:tabs.updatePage,closePage:tabs.closePage,
    workspaceReady(){},report,
    dispose(){disposed=true;++revision;window.removeEventListener("hh:extension-expand",expand);window.removeEventListener("hh:extension-collapse",collapse);moreOverlay?.destroy();contributions.dispose();tabs.dispose();notices.dispose()}
  }
}
