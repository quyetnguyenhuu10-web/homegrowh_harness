import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { createExtensionWorkspace } from "../../renderer/src/extension_workspace.owner.js"
import { createExtensionTabs } from "../../renderer/src/extension_tabs.owner.js"
import type { WorkspaceSurfaceViews } from "../../renderer/src/extension_workspace.contract.js"
import type { ExtensionInfo, ExtensionOpenContext, ExtensionSurface } from "../../renderer/src/extension_surface.contract.js"

test("live HTTP directory, independent browser documents, and superseded local open disposal", async () => {
  const win = new Window()
  const keys = ["document","window","Event","CustomEvent"] as const
  const old = keys.map(key => Object.getOwnPropertyDescriptor(globalThis,key))
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,value:key==="window"?win:win[key]})
  document.body.innerHTML='<div id="hh-host-panel"><div id="hh-extension-tabs"></div><div id="hh-extension-content"><section id="hh-extension-view"></section></div><nav id="hh-extension-rail"></nav></div>'
  const icon="http://127.0.0.1:4567/icon.svg"
  let entries:ExtensionInfo[]=[{id:"browser",title:"Live Browser",icon},{id:"github",title:"Live Git",icon},{id:"codex-gateway",title:"Vendor",icon}]
  const requests:ExtensionOpenContext[]=[],closed:string[]=[],errors:unknown[]=[]
  const mounted=new Map<string,{doc:ExtensionSurface;slot:HTMLElement;context:string;tabKey?:number}>()
  let active:string|undefined
  const key=(id:string,tabKey?:number)=>JSON.stringify([id,tabKey])
  const park=()=>{const current=active&&mounted.get(active);if(current){current.slot.hidden=true;current.slot.id="parked-"+current.doc.handle};active=undefined;return !!current}
  const remove=(id?:string,tabKey?:number)=>{for(const [k,v] of mounted){if((id===undefined||id===v.doc.id)&&(tabKey===undefined||tabKey===v.tabKey)){closed.push(v.doc.handle);v.slot.remove();mounted.delete(k);if(active===k)active=undefined}}}
  const views:WorkspaceSurfaceViews={
    park,clear(){if(active){const v=mounted.get(active)!;remove(v.doc.id,v.tabKey)}},
    restore(id,slot,tabKey){const k=key(id,tabKey),v=mounted.get(k);if(!v)return null;park();slot.remove();v.slot.id="hh-extension-view";v.slot.hidden=false;active=k;return v.slot},
    disposeRetained:remove,isRetained:(id,k)=>mounted.has(key(id,k)),ownsView:id=>[...mounted.values()].some(v=>v.doc.id===id),
    lifecycleOf:()=>"dispose",switchLifecycle:()=>"dispose",current:()=>active?mounted.get(active)?.doc.id??null:null,
    currentKey:()=>active?mounted.get(active)?.tabKey:undefined,currentSurface:()=>active?mounted.get(active)?.doc:undefined,
    surfaceOf:(id,k)=>mounted.get(key(id,k))?.doc,contextOf:(id,k)=>mounted.get(key(id,k))?.context,
    async mount(id,doc,slot,options){park();active=key(id,options.tabKey);mounted.set(active,{doc,slot,context:options.context,tabKey:options.tabKey})},dispose(){remove()}
  }
  let late: ((value:{value:ExtensionSurface;error:null})=>void)|undefined
  const vendorSelections:unknown[]=[]
  const ui=createExtensionWorkspace({
    async list(){return {value:entries,error:null}},
    async open(input){requests.push(input);if(input.id==="github")return new Promise(resolve=>{late=resolve})
      return {value:{id:input.id,handle:"browser-"+requests.length,url:"http://127.0.0.1:4567/page/"+requests.length},error:null}},
    async dispose(handle){closed.push(handle)},
    async selectVendor(handle,id,conversationId){vendorSelections.push({handle,id,conversationId});return {value:true,error:null}}
  },views,async()=>{},undefined,undefined,{createTabs:createExtensionTabs,createNotifications:()=>({show:cause=>errors.push(cause),showStatus:()=>0,clear(){},dispose(){}})})
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
  try {
    await ui.refreshCatalog(true)
    expect([...document.querySelectorAll(".hh-extension-home-entry")].map(e=>e.textContent)).toContain("Live Browser")
    expect(document.querySelector(".extension-catalog")).not.toBeNull()
    ui.setConversation("conversation-1",undefined,"D:/repo")
    const input=document.querySelector<HTMLInputElement>(".hh-extension-searchbar input")!
    const search=async(q:string)=>{input.value=q;input.dispatchEvent(new win.KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush()}
    await search("alpha")
    document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
    await search("beta")
    expect(requests).toEqual([{id:"browser",conversationId:"conversation-1",repositoryPath:"D:/repo",query:"alpha"},{id:"browser",conversationId:"conversation-1",repositoryPath:"D:/repo",query:"beta"}])
    expect(mounted.size).toBe(2)
    const browserTabs=[...document.querySelectorAll<HTMLButtonElement>(".hh-extension-tab-select")].filter(x=>["alpha","beta"].includes(x.textContent??""))
    browserTabs[0]!.click();await flush()
    expect(requests).toHaveLength(2)
    expect(views.currentSurface()?.handle).toBe("browser-1")
    browserTabs[0]!.parentElement!.querySelector<HTMLButtonElement>(".hh-extension-tab-close")!.click();await flush()
    expect(closed).toEqual(["browser-1"])
    expect(views.currentSurface()?.handle).toBe("browser-2")
    const opening=ui.openInstalled("github")
    ui.showCatalog()
    late!({value:{id:"github",handle:"late-git",url:"http://127.0.0.1:4567/git"},error:null})
    await opening
    expect(closed).toContain("late-git")
    expect(views.ownsView("github")).toBe(false)
    entries=entries.filter(x=>x.id!=="browser")
    await ui.refreshCatalog(true)
    expect(closed).toContain("browser-2")
    await ui.openInstalled("codex-gateway")
    const handle=ui.activeVendorHandle("codex-gateway")!
    expect(handle).toBeTruthy()
    const before=requests.length
    ui.setConversation("conversation-2",undefined,"D:/repo")
    await ui.selectVendor("codex-gateway","conversation-2",handle)
    expect(requests).toHaveLength(before)
    expect(vendorSelections).toEqual([{handle,id:"codex-gateway",conversationId:"conversation-2"}])
    await expect(ui.selectVendor("codex-gateway","conversation-2","stale-handle")).rejects.toThrow()
    ui.showCatalog()
    expect(ui.activeVendorHandle("codex-gateway")).toBeUndefined()
    await expect(ui.selectVendor("codex-gateway","conversation-2",handle)).rejects.toThrow()
    expect(errors).toEqual([])
  } finally {ui.dispose();for(let i=0;i<keys.length;i++){const descriptor=old[i];if(descriptor)Object.defineProperty(globalThis,keys[i]!,descriptor);else Reflect.deleteProperty(globalThis,keys[i]!)};await win.happyDOM.close()}
})
