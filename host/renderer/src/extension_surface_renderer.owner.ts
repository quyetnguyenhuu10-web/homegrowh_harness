import { extensionSurface, type ExtensionSurface, type ExtensionSurfaceKind,
  type ExtensionSurfaceBounds,type ExtensionBrowserState } from "./extension_surface.contract.js"
import { createElement, ArrowLeft, ArrowRight, RotateCw } from "lucide"
import { nativeFrameInterior } from "./chat_surface_webview.owner.js"

type Transport = {
  allocate(key: string): Promise<{src:string;partition:string;kind:ExtensionSurfaceKind}>
  ready(key:string):Promise<void>
  geometry(key:string,bounds:ExtensionSurfaceBounds):Promise<void>
  close(key:string):Promise<void>
  browser?(key:string,action:"navigate"|"back"|"forward"|"reload",url?:string):Promise<void>
  browserRecent?():Promise<string[]>
}
type Options = { tabKey?:number; lifecycle:"retain"|"dispose"; context:string }
type BrowserChrome={toolbar:HTMLElement;viewport:HTMLElement;address:HTMLInputElement;back:HTMLButtonElement;forward:HTMLButtonElement;notice:HTMLElement;loading:HTMLElement;suggestions:HTMLElement;state:ExtensionBrowserState}
type Mounted = { document:ExtensionSurface; slot:HTMLElement; options:Options; kind?:ExtensionSurfaceKind; ready:boolean; guest?:HTMLElement; last?:string;browser?:BrowserChrome }
const keyFor = (id:string,tabKey?:number) => JSON.stringify([id,tabKey??null])

/** Only Host-owned rectangles and guest handles live in this renderer. The
 * local guest is always closed by exact handle; no extension JS is loaded
 * into this document. A hidden tab remains mounted until an explicit close. */
export function createExtensionSurfaceRenderer(transport:Transport,report:(cause:unknown)=>void) {
  const mounted=new Map<string,Mounted>()
  let current:Mounted|undefined,disposed=false,frame:number|undefined
  const content=()=>document.getElementById("hh-extension-content")
  const measure=(item:Mounted):ExtensionSurfaceBounds=>{
    const slot=item.slot, host=content(), rect=(item.browser?.viewport??slot).getBoundingClientRect(), clip=host?.getBoundingClientRect()
    let visible=item.ready && current===item && slot.isConnected && !!host?.contains(slot) &&
      !slot.closest("[hidden],[inert],[aria-hidden='true']")
    if(item.browser&&(item.browser.state.loading||!!item.browser.state.error||!item.browser.suggestions.hidden))visible=false
    for(let n:HTMLElement|null=slot;visible && n;n=n.parentElement) {
      const css=getComputedStyle(n)
      if(css.display==="none" || css.visibility!=="visible") visible=false
    }
    let x=Math.max(0,rect.left,clip?.left??0), y=Math.max(0,rect.top,clip?.top??0)
    let right=Math.min(window.innerWidth,rect.right,clip?.right??0)
    let bottom=Math.min(window.innerHeight,rect.bottom,clip?.bottom??0)
    const native=item.kind==="webcontentsview"||!!item.browser
    const panel=slot.closest<HTMLElement>("#hh-host-panel")
    if(native&&panel){
      // Keep native extension content rectangular, inside the physical Host
      // border, including its fractional-DPI edge reservation. Do not inset
      // DOM webviews or inherit the Host's corner radius.
      const css=getComputedStyle(panel), frame=panel.getBoundingClientRect()
      const px=(value:string)=>Math.max(0,Number.parseFloat(value)||0)
      const left=px(css.borderLeftWidth),top=px(css.borderTopWidth)
      const rightStroke=px(css.borderRightWidth),bottomStroke=px(css.borderBottomWidth)
      const interior=nativeFrameInterior({left:Math.max(x,frame.left+left),top:Math.max(y,frame.top+top),right:Math.min(right,frame.right-rightStroke),bottom:Math.min(bottom,frame.bottom-bottomStroke)},frame,{
        left,top,right:rightStroke,bottom:bottomStroke,
        bottomRightRadius:0,bottomLeftRadius:0,
      },window.devicePixelRatio||1)
      x=interior.x;y=interior.y;right=x+interior.width;bottom=y+interior.height
    }
    // Native surfaces sit above Host HTML. Hide while a Host overlay covers
    // any part of the outlet rather than allowing the guest to cover menus.
    if(visible && (item.kind==="webcontentsview"||item.document.id==="browser") && right>x && bottom>y) {
      for(const [fx,fy] of [[.1,.1],[.5,.1],[.9,.1],[.1,.5],[.5,.5],[.9,.5],[.1,.9],[.5,.9],[.9,.9]]) {
        const hit=document.elementFromPoint(x+(right-x)*fx,y+(bottom-y)*fy)
        if(hit && (item.browser ? !item.browser.viewport.contains(hit) : hit!==slot&&!slot.contains(hit))) {visible=false;break}
      }
    }
    return {x,y,width:Math.max(0,right-x),height:Math.max(0,bottom-y),visible}
  }
  const project=()=>{
    frame=undefined
    if(disposed)return
    for(const item of mounted.values()) {
      if(!item.ready)continue
      const bounds=measure(item)
      const guestVisible=bounds.visible&&!item.browser
      if(item.guest && item.guest.style.visibility!==(guestVisible?"visible":"hidden"))
        item.guest.style.visibility=guestVisible?"visible":"hidden"
      const signature=JSON.stringify(bounds)
      if(item.last===signature)continue
      item.last=signature
      if(item.kind==="webcontentsview"||item.document.id==="browser") void transport.geometry(item.document.handle,bounds).catch(report)
    }
  }
  const schedule=()=>{if(!disposed&&frame===undefined)frame=requestAnimationFrame(project)}
  const resize=new ResizeObserver(schedule)
  const mutations=new MutationObserver(schedule)
  mutations.observe(document.documentElement,{subtree:true,childList:true,attributes:true,
    attributeFilter:["class","style","hidden","inert","aria-hidden","data-shell-open","data-rail-visible","data-application-view"]})
  window.addEventListener("resize",schedule)
  document.addEventListener("transitionend",schedule,true)
  document.addEventListener("animationend",schedule,true)
  const browserState=(state:ExtensionBrowserState)=>{
    const item=[...mounted.values()].find(candidate=>candidate.document.handle===state.handle&&candidate.document.id==="browser")
    if(!item||disposed)return
    if(!item.browser){
      const node=<K extends keyof HTMLElementTagNameMap>(tag:K,css:string)=>{const result=document.createElement(tag);result.className=css;return result}
      const toolbar=node("div","hh-browser-toolbar"),nav=node("div","hh-browser-nav-group")
      const viewport=node("div","hh-browser-external-viewport")
      const notice=node("div","hh-browser-notice");notice.hidden=true
      const loading=node("div","hh-browser-loading");loading.setAttribute("role","status");loading.setAttribute("aria-label","Đang tải trang");loading.append(node("span","hh-browser-spinner"))
      const addressWrap=node("div","hh-browser-address-wrap"),address=node("input","hh-browser-address"),suggestions=node("div","hh-browser-suggestions")
      address.type="text";address.spellcheck=false;address.placeholder="Nhập địa chỉ hoặc từ khóa";address.setAttribute("aria-label","Địa chỉ trình duyệt");suggestions.hidden=true
      const action=(value:"back"|"forward"|"reload")=>void transport.browser?.(item.document.handle,value).catch(report)
      const control=(label:string,icon:typeof ArrowLeft,value:"back"|"forward"|"reload")=>{
        const button=node("button","hh-browser-nav");button.type="button";button.title=label;button.setAttribute("aria-label",label)
        button.append(createElement(icon,{width:16,height:16,"stroke-width":1.75,"aria-hidden":"true"}));button.onclick=()=>action(value);nav.append(button);return button
      }
      const back=control("Quay lại",ArrowLeft,"back"),forward=control("Tiến tới",ArrowRight,"forward")
      control("Tải lại",RotateCw,"reload").classList.add("hh-browser-reload")
      const navigate=async(query:string)=>{
        if(!transport.browser||!query.trim())return
        if(mounted.get(keyFor(item.document.id,item.options.tabKey))!==item)return
        await transport.browser(item.document.handle,"navigate",query)
      }
      address.onkeydown=event=>{if(event.key==="Enter"&&!event.isComposing){event.preventDefault();const value=address.value;address.blur();suggestions.hidden=true;void navigate(value).catch(report)}}
      address.onfocus=()=>{
        address.select()
        void transport.browserRecent?.().then(values=>{
          if(document.activeElement!==address||disposed)return
          suggestions.replaceChildren()
          for(const value of values){
            const button=node("button","hh-browser-history-item");button.type="button";button.textContent=value
            button.onclick=()=>{suggestions.hidden=true;address.blur();void navigate(value).catch(report)}
            suggestions.append(button)
          }
          suggestions.hidden=values.length===0;schedule()
        }).catch(report)
      }
      addressWrap.addEventListener("focusout",event=>{if(!addressWrap.contains(event.relatedTarget as Node|null)){suggestions.hidden=true;schedule()}})
      addressWrap.append(address,suggestions);toolbar.append(nav,addressWrap);viewport.append(notice,loading)
      item.slot.append(toolbar,viewport);item.browser={toolbar,viewport,address,back,forward,notice,loading,suggestions,state}
      if(item.guest)item.guest.style.display="none"
      item.last=undefined
    }
    const chrome=item.browser;chrome.state=state
    if(document.activeElement!==chrome.address)chrome.address.value=state.url
    chrome.back.disabled=!state.canGoBack;chrome.forward.disabled=!state.canGoForward
    chrome.notice.textContent=state.error??"";chrome.notice.hidden=!state.error
    chrome.loading.hidden=!state.loading
    // The native website stays below the Host toolbar and disappears while
    // its suggestions, load cover or error notice require that rectangle.
    window.dispatchEvent(new CustomEvent("hh:extension-tab-metadata",{detail:{
      extensionId:"browser",tabKey:item.options.tabKey,title:state.title||state.url, url:state.url,
      faviconUrl:state.faviconUrl,loading:state.loading
    }}))
    schedule()
  }
  const retire=(item:Mounted)=>{
    const identity=keyFor(item.document.id,item.options.tabKey)
    if(mounted.get(identity)!==item)return
    mounted.delete(identity)
    if(current===item)current=undefined
    resize.unobserve(item.slot)
    // Removing an attached webview destroys its guest before main can mark
    // the destruction intentional. Hide now; detach only after local close.
    item.slot.hidden=true;item.slot.inert=true
    item.slot.id="hh-extension-retiring-"+item.document.handle
    if(item.guest)item.guest.style.visibility="hidden"
    void transport.close(item.document.handle).catch(report).finally(()=>item.slot.remove())
    schedule()
  }
  const park=()=>{
    if(!current)return false
    current.slot.hidden=true;current.slot.inert=true
    current.slot.id="hh-extension-parked-"+current.document.handle
    if(current.guest)current.guest.style.visibility="hidden"
    if((current.kind==="webcontentsview"||current.document.id==="browser")&&current.ready)
      void transport.geometry(current.document.handle,{x:0,y:0,width:0,height:0,visible:false}).catch(report)
    current.last=undefined
    current=undefined
    schedule()
    return true
  }
  return {
    current:()=>current?.document.id??null,
    currentKey:()=>current?.options.tabKey,
    currentSurface:()=>current?.document,
    async navigateBrowser(tabKey:number,query:string){
      const item=mounted.get(keyFor("browser",tabKey))
      if(!item?.browser||!transport.browser||item!==current)return false
      await transport.browser(item.document.handle,"navigate",query)
      return true
    },
    ownsView:(id:string)=>[...mounted.values()].some(x=>x.document.id===id),
    isRetained:(id:string,tabKey?:number)=>mounted.has(keyFor(id,tabKey)),
    contextOf:(id:string,tabKey?:number)=>mounted.get(keyFor(id,tabKey))?.options.context,
    surfaceOf:(id:string,tabKey?:number)=>mounted.get(keyFor(id,tabKey))?.document,
    lifecycleOf:(id:string)=>[...mounted.values()].find(item=>item.document.id===id)?.options.lifecycle,
    switchLifecycle:()=>current?.options.lifecycle??"dispose",
    park,
    restore(id:string,placeholder:HTMLElement,tabKey?:number) {
      const item=mounted.get(keyFor(id,tabKey))
      if(!item?.ready)return null
      if(current!==item)park()
      placeholder.remove()
      // Retained webviews never leave the DOM. Detaching the element could
      // destroy the guest even though the local guest is still live.
      item.slot.id="hh-extension-view"
      item.slot.hidden=false;item.slot.inert=false
      current=item
      schedule()
      return item.slot
    },
    async mount(id:string,raw:unknown,slot:HTMLElement,options:Options) {
      const doc=extensionSurface(raw)
      if(doc.id!==id || disposed || !content()?.contains(slot)) {
        await transport.close(doc.handle);throw Error("Extension surface has no authorized Host outlet")
      }
      const identity=keyFor(id,options.tabKey)
      const previous=mounted.get(identity)
      if(previous)retire(previous)
      park()
      const item:Mounted={document:doc,slot,options,ready:false}
      mounted.set(identity,item);current=item
      resize.observe(slot)
      try {
        const grant=await transport.allocate(doc.handle)
        if(mounted.get(identity)!==item || disposed)throw Error("Extension surface superseded")
        if(grant.kind!=="webview"&&grant.kind!=="webcontentsview")throw Error("Invalid Main embedding grant")
        item.kind=grant.kind
        if(grant.kind==="webview") {
          const guest=document.createElement("webview")
          guest.setAttribute("partition",grant.partition)
          guest.setAttribute("src",grant.src)
          guest.style.cssText="display:flex;width:100%;height:100%;border:0;visibility:hidden"
          item.guest=guest
          slot.append(guest)
        }
        await transport.ready(doc.handle)
        if(mounted.get(identity)!==item || disposed)throw Error("Extension surface superseded")
        item.ready=true;schedule()
      }catch(cause){retire(item);throw cause}
    },
    clear(){if(current)retire(current)},
    disposeRetained(id?:string,tabKey?:number) {
      for(const item of [...mounted.values()])
        if((id===undefined||item.document.id===id) && (tabKey===undefined||item.options.tabKey===tabKey))retire(item)
    },
    schedule,
    browserState,
    dispose() {
      disposed=true
      if(frame!==undefined)cancelAnimationFrame(frame)
      resize.disconnect();mutations.disconnect()
      window.removeEventListener("resize",schedule)
      document.removeEventListener("transitionend",schedule,true)
      document.removeEventListener("animationend",schedule,true)
      for(const item of [...mounted.values()])retire(item)
    },
  }
}
