/* Real Electron click-through using production tab, workspace and both guest owners. */
const assert=require("node:assert/strict")
const {spawnSync}=require("node:child_process")
const {createServer}=require("node:http")
const {mkdtempSync,writeFileSync,rmSync,readFileSync}=require("node:fs")
const {tmpdir}=require("node:os")
const {join,resolve}=require("node:path")
if(!process.versions.electron){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE
  const child=spawnSync(require("electron"),[__filename],{env,windowsHide:true,stdio:"inherit",timeout:60000})
  if(child.error)console.error(child.error)
  process.exit(child.status??1)
}
const {app,BrowserWindow,ipcMain}=require("electron")
const {buildSync}=require("esbuild")
app.disableHardwareAcceleration()
const temp=mkdtempSync(join(tmpdir(),"hh-extension-ui-"))
app.setPath("userData",join(temp,"profile"))
const src=resolve(__dirname,"../src")
const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve("http://127.0.0.1:"+server.address().port)))
const bundle=(contents,platform,format,outfile)=>buildSync({stdin:{contents,resolveDir:src,loader:"ts"},bundle:true,platform,format,external:platform==="node"?["electron"]:[],...(outfile?{outfile}:{write:false})})
async function run(){
  const main=join(temp,"main.cjs")
  bundle('export {createExtensionSurfaceOwner} from "./extension_surface.owner.ts";export {createRemoteHostRuntime} from "./host_runtime_client.public.ts"',"node","cjs",main)
  const {createExtensionSurfaceOwner,createRemoteHostRuntime}=require(main)
  const preload=join(temp,"preload.cjs")
  writeFileSync(preload,'const {contextBridge,ipcRenderer}=require("electron");contextBridge.exposeInMainWorld("fixture",{invoke:(...args)=>ipcRenderer.invoke("fixture:extension",...args)})')
  const errors=[],requests=[],guestByHandle=new Map(),closed=[],remoteClosed=[]
  const token="f".repeat(64)
  const entries=[{id:"browser",title:"Browser Live",icon:""},{id:"github",title:"Git Live",icon:""}]
  let origin
  const server=createServer(async(req,res)=>{
    if(req.url==="/extensions"||req.url==="/extensions/open"||req.url==="/extensions/close"){
      assert.equal(req.headers.authorization,"Bearer "+token)
      res.setHeader("content-type","application/json")
      if(req.url==="/extensions"){assert.equal(req.method,"GET");res.end(JSON.stringify(entries));return}
      assert.equal(req.method,"POST")
      const chunks=[];for await(const chunk of req)chunks.push(chunk)
      const input=JSON.parse(Buffer.concat(chunks))
      if(req.url==="/extensions/close"){remoteClosed.push(input);res.end(JSON.stringify({closed:true}));return}
      requests.push(input)
      res.end(JSON.stringify({url:origin+"/app/"+input.id+"?serial="+requests.length,pageId:"page-"+requests.length}));return
    }
    if(req.url==="/icon"){res.setHeader("content-type","image/svg+xml");res.end('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="red"/></svg>');return}
    res.setHeader("content-type","text/html")
    if(req.url==="/parent"){res.end('<html><body style="margin:0;background:#101010;color:white"><div id="hh-host-panel" data-shell-open="true" style="position:absolute;left:0;top:0;width:480px;height:600px"><div class="extension-workspace"><header class="hh-right-panel-header"><div class="hh-extension-tabs" id="hh-extension-tabs"></div></header><div id="hh-extension-content" class="extension-content" style="width:480px"><section id="hh-extension-view" class="host-contributed-view" hidden></section></div><nav id="hh-extension-rail" class="extension-rail" hidden></nav></div></div></body></html>');return}
    res.end("<html><body><h1 id=app>"+req.url+"</h1></body></html>")
  })
  origin=await listen(server);for(const entry of entries)entry.icon=origin+"/icon"
  const client=createRemoteHostRuntime(origin+"/v1/host/request",token,origin+"/v1/host/request")
  const window=new BrowserWindow({show:false,width:800,height:650,webPreferences:{preload,webviewTag:true,contextIsolation:true,sandbox:true,nodeIntegration:false}})
  const owner=createExtensionSurfaceOwner(window,{kindOf:id=>id==="browser"?"webview":"webcontentsview",report:cause=>errors.push(String(cause)),async closePage(id,pageId){const r=await client.closeExtension({id,pageId});if(r.error)throw r.error}})
  const issued=new Map()
  window.webContents.on("will-attach-webview",(event,preferences,params)=>{if(owner.authorizeWebview(preferences,params)!=="allow")event.preventDefault()})
  window.webContents.on("did-attach-webview",(_event,guest)=>{assert.equal(owner.bindWebview(guest),true);for(const [handle,partition] of issued)if(guest.session===require("electron").session.fromPartition(partition))guestByHandle.set(handle,guest)})
  ipcMain.handle("fixture:extension",async(event,method,...args)=>{
    assert.equal(event.sender,window.webContents)
    if(method==="list")return client.listExtensions()
    if(method==="open"){const epoch=owner.epoch(),receipt=await client.openExtension(args[0]);if(receipt.error)return receipt;return {value:await owner.accept(args[0].id,receipt.value,epoch),error:null}}
    if(method==="allocate"){const grant=owner.allocate(...args);issued.set(args[0],grant.partition);return grant}
    if(method==="ready"){await owner.awaitReady(args[0]);if(!guestByHandle.has(args[0])){const view=window.contentView.children.find(v=>v.webContents&&v.webContents.session===require("electron").session.fromPartition(issued.get(args[0])));if(view)guestByHandle.set(args[0],view.webContents)}return}
    if(method==="geometry")return owner.geometry(...args)
    if(method==="close"){await owner.close(args[0]);closed.push(args[0]);return}
    throw Error("Unknown test method")
  })
  const js=bundle(`
    import {createExtensionWorkspace} from "../../renderer/src/extension_workspace.owner.ts"
    import {createExtensionTabs} from "../../renderer/src/extension_tabs.owner.ts"
    import {createExtensionSurfaceRenderer} from "../../renderer/src/extension_surface_renderer.owner.ts"
    const invoke=(...args)=>window.fixture.invoke(...args)
    window.errors=[]
    const report=e=>window.errors.push(String(e))
    const views=createExtensionSurfaceRenderer({allocate:(...a)=>invoke("allocate",...a),ready:k=>invoke("ready",k),geometry:(...a)=>invoke("geometry",...a),close:k=>invoke("close",k)},report)
    window.views=views
    window.ui=createExtensionWorkspace({list:()=>invoke("list"),open:c=>invoke("open",c),dispose:k=>invoke("close",k)},views,async()=>{},undefined,undefined,{createTabs:createExtensionTabs,createNotifications:()=>({show:report,showStatus:()=>0,clear(){},dispose(){}})})
  `,"browser","iife").outputFiles[0].text
  const evaluate=code=>window.webContents.executeJavaScript(code)
  const until=async predicate=>{const deadline=Date.now()+10000;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,25))}throw Error("Fixture deadline exceeded")}
  try{
    await window.loadURL(origin+"/parent")
    await window.webContents.insertCSS(["extension_panel.css","extension_workspace.css","extension_tabs.css"].map(name=>readFileSync(join(src,"../../renderer/src",name),"utf8")).join("\n"))
    await evaluate(js)
    await evaluate('ui.refreshCatalog(true)')
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".hh-extension-home-entry")].map(e=>e.textContent)'),["Browser Live","Changes","Extensions"])
    await evaluate('ui.setConversation("c1",undefined,"D:/repo");const input=document.querySelector(".hh-extension-searchbar input");input.value="first query";input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))')
    await until(()=>evaluate('views.current()?.includes("browser") && !!document.querySelector("#hh-extension-view webview") && !document.querySelector("#hh-extension-view")?.hasAttribute("aria-busy")'))
    const browser=await evaluate('views.currentSurface()')
    assert.equal(await guestByHandle.get(browser.handle).executeJavaScript('document.querySelector("#app").textContent'),"/app/browser?serial=1")
    await evaluate('document.querySelector(".hh-extension-tab-add").click();document.querySelector(\'[data-extension-id="github"].hh-extension-home-entry\').click()')
    await until(()=>evaluate('views.current()==="github" && !document.querySelector("#hh-extension-view")?.hasAttribute("aria-busy")'))
    const git=await evaluate('views.currentSurface()')
    assert.equal(await guestByHandle.get(git.handle).executeJavaScript('document.querySelector("#app").textContent'),"/app/github?serial=2")
    assert.equal(guestByHandle.get(browser.handle).isDestroyed(),false)
    await evaluate('[...document.querySelectorAll(".hh-extension-tab-select")].find(e=>e.textContent==="first query").click()')
    await until(()=>evaluate('views.current()==="browser"'))
    assert.equal((await evaluate('views.currentSurface()')).handle,browser.handle)
    await evaluate('window.dispatchEvent(new Event("hh:extension-collapse"));window.dispatchEvent(new Event("hh:extension-expand"))')
    await until(()=>evaluate('views.current()==="browser"'))
    assert.equal((await evaluate('views.currentSurface()')).handle,browser.handle)
    await evaluate('document.querySelector(\'.hh-extension-tab[data-active="true"] .hh-extension-tab-close\').click()')
    await until(()=>closed.includes(browser.handle))
    assert.equal(guestByHandle.get(browser.handle).isDestroyed(),true)
    assert.equal(guestByHandle.get(git.handle).isDestroyed(),false)
    await evaluate('ui.dispose()')
    await until(()=>closed.includes(git.handle))
    assert.equal(guestByHandle.get(git.handle).isDestroyed(),true)
    assert.deepEqual(remoteClosed,[{id:"browser",pageId:"page-1"},{id:"github",pageId:"page-2"}])
    assert.deepEqual(requests,[{id:"browser",repositoryPath:"D:/repo",conversationId:"c1",query:"first query"},{id:"github",repositoryPath:"D:/repo",conversationId:"c1"}])
    assert.deepEqual(errors,[])
    assert.deepEqual(await evaluate('window.errors'),[])
    console.log("PASS real HTTP Right Panel: directory, query, both guests, switching, collapse, local X close")
  }finally{await owner.clear().catch(()=>{});await client.close();window.destroy();ipcMain.removeHandler("fixture:extension");server.close()}
}
app.whenReady().then(run).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
process.on("exit",()=>{try{rmSync(temp,{recursive:true,force:true})}catch{}})
