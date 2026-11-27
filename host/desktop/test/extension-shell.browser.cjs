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
  buildSync({entryPoints:[join(src,"desktop_preload.public.ts")],bundle:true,platform:"node",format:"cjs",external:["electron"],loader:{".css":"text",".svg":"dataurl"},outfile:preload})
  const errors=[],requests=[],guestByHandle=new Map(),closed=[],remoteClosed=[]
  let releaseCatalog,releaseDocument,releaseOpen
  const catalogGate=new Promise(resolve=>{releaseCatalog=resolve})
  const documentGate=new Promise(resolve=>{releaseDocument=resolve})
  const openGate=new Promise(resolve=>{releaseOpen=resolve})
  const token="f".repeat(64)
  const entries=[{id:"browser",title:"Browser Live",icon:""},{id:"github",title:"Git Live",icon:""}]
  let origin
  const server=createServer(async(req,res)=>{
    if(req.url==="/extensions"||req.url==="/extensions/open"||req.url==="/extensions/close"){
      assert.equal(req.headers.authorization,"Bearer "+token)
      res.setHeader("content-type","application/json")
      if(req.url==="/extensions"){assert.equal(req.method,"GET");await catalogGate;res.end(JSON.stringify(entries));return}
      assert.equal(req.method,"POST")
      const chunks=[];for await(const chunk of req)chunks.push(chunk)
      const input=JSON.parse(Buffer.concat(chunks))
      if(req.url==="/extensions/close"){remoteClosed.push(input);res.end(JSON.stringify({closed:true}));return}
      requests.push(input)
      if(input.id==="browser"&&requests.length===1)await openGate
      res.end(JSON.stringify({url:origin+"/app/"+input.id+"?serial="+requests.length,pageId:"page-"+requests.length}));return
    }
    if(req.url==="/icon"){res.setHeader("content-type","image/svg+xml");res.end('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="red"/></svg>');return}
    res.setHeader("content-type","text/html")
    if(req.url==="/parent"){res.end('<html><body style="margin:0;background:#101010;color:white"><div class="desktop-titlebar"></div><div id="root"></div></body></html>');return}
    if(req.url==="/app/browser?serial=1")await documentGate
    res.end("<html><body><h1 id=app>"+req.url+"</h1></body></html>")
  })
  origin=await listen(server);for(const entry of entries)entry.icon=origin+"/icon"
  const client=createRemoteHostRuntime(origin+"/v1/host/request",token,origin+"/v1/host/request")
  const window=new BrowserWindow({show:false,width:800,height:650,webPreferences:{preload,webviewTag:true,contextIsolation:true,sandbox:true,nodeIntegration:false}})
  const owner=createExtensionSurfaceOwner(window,{kindOf:id=>id==="browser"?"webview":"webcontentsview",report:cause=>errors.push(String(cause)),async closePage(id,pageId){const r=await client.closeExtension({id,pageId});if(r.error)throw r.error}})
  const issued=new Map()
  window.webContents.on("will-attach-webview",(event,preferences,params)=>{if(owner.authorizeWebview(preferences,params)!=="allow")event.preventDefault()})
  window.webContents.on("did-attach-webview",(_event,guest)=>{assert.equal(owner.bindWebview(guest),true);for(const [handle,partition] of issued)if(guest.session===require("electron").session.fromPartition(partition))guestByHandle.set(handle,guest)})
  const pass=value=>({value,error:null})
  const handle=(name,fn)=>ipcMain.handle(name,async(event,...args)=>{assert.equal(event.sender,window.webContents);return fn(...args)})
  handle("desktop:extensions-list",()=>client.listExtensions())
  handle("desktop:extensions-catalog",()=>pass(entries.map(entry=>({...entry,installed:true,operations:[]}))))
  handle("desktop:extensions-open",async input=>{const epoch=owner.epoch(),r=await client.openExtension(input);return r.error?r:pass(await owner.accept(input.id,r.value,epoch))})
  handle("desktop:extension-surface",async({method,handle,kind,bounds})=>{
    if(method==="allocate"){const grant=owner.allocate(handle);issued.set(handle,grant.partition);return pass(grant)}
    if(method==="ready"){await owner.awaitReady(handle);if(!guestByHandle.has(handle)){const v=window.contentView.children.find(v=>v.webContents&&v.webContents.session===require("electron").session.fromPartition(issued.get(handle)));if(v)guestByHandle.set(handle,v.webContents)};return pass(true)}
    if(method==="geometry")return pass(owner.geometry(handle,bounds))
    if(method==="close"){await owner.close(handle);closed.push(handle);return pass(true)}
    throw Error("Unexpected surface operation "+method)
  })
  handle("desktop:workspace-entry",()=>pass({pluginId:"chat-workspace",url:origin+"/fake",independentFrontend:true}))
  handle("desktop:application-layout",()=>pass(true))
  handle("desktop:workspace-frontend-navigation",()=>pass({revision:0,visible:true}))
  handle("desktop:host-search-history",()=>pass([]))
  handle("desktop:app-update",()=>pass({phase:"idle",version:"0.2.0",progress:0}))
  handle("desktop:chat-surface-overlay-escape",()=>pass(true))
  handle("desktop:chat-surface-overview-present",()=>pass(true))
  const evaluate=code=>window.webContents.executeJavaScript(code)
  const until=async predicate=>{const deadline=Date.now()+10000;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,25))}throw Error("Fixture deadline exceeded")}
  try{
    await window.loadURL(origin+"/parent")
    await until(()=>evaluate('!!document.getElementById("hh-host-right-toggle") && !!document.querySelector("#hh-host-workspace-frame")'))
    await evaluate('document.getElementById("hh-host-right-toggle").click()')
    // Neither the catalog nor the first app document may block dock geometry.
    const firstPaint=await evaluate('new Promise(resolve=>requestAnimationFrame(()=>{const panel=document.getElementById("hh-host-panel");resolve({width:panel.getBoundingClientRect().width,home:!document.getElementById("hh-extension-home").hidden,transition:getComputedStyle(document.getElementById("hh-host-shell")).transitionProperty})}))')
    assert.ok(firstPaint.width>300&&firstPaint.home,JSON.stringify(firstPaint))
    releaseCatalog()
    await until(()=>evaluate('document.getElementById("hh-host-panel").dataset.shellOpen==="true" && document.querySelectorAll(".hh-extension-home-entry").length===3 && document.getElementById("hh-host-panel").getBoundingClientRect().width>300'))
    const layout=await evaluate('(()=>{const panel=document.getElementById("hh-host-panel"),home=document.getElementById("hh-extension-home"),button=document.querySelector(".hh-extension-home-entry"),header=document.querySelector(".hh-right-panel-header");return [panel.getBoundingClientRect().width,home.getBoundingClientRect().height,button.getBoundingClientRect().width,header.getBoundingClientRect().height,!!button.querySelector("img")]})()')
    assert.ok(layout[0]>100&&layout[1]>100&&layout[2]>100&&layout[3]===52&&layout[4],JSON.stringify(layout))
    const click=async selector=>evaluate('(()=>{const button=document.querySelector('+JSON.stringify(selector)+');const rect=button.getBoundingClientRect();const x=rect.x+rect.width/2,y=rect.y+rect.height/2;if(!button.contains(document.elementFromPoint(x,y)))throw Error("Control not hit-test visible: "+button.outerHTML);button.click()})()')
    await click('[data-extension-id="browser"].hh-extension-home-entry')
    await until(()=>requests.length===1)
    assert.equal(await evaluate('!!document.querySelector("#hh-extension-view.extension-loading,#hh-extension-view .extension-loading__body")'),false,"Host skeleton covered the pending app open")
    releaseOpen()
    await until(()=>evaluate('document.querySelector("#hh-extension-view")?.dataset.phase==="mounting"'))
    assert.equal(await evaluate('!!document.querySelector("#hh-extension-view.extension-loading,#hh-extension-view .extension-loading__body")'),false,"Host skeleton covered the extension document")
    releaseDocument()
    await until(()=>requests.length===1&&guestByHandle.size===1)
    const browser=[...guestByHandle.keys()][0]
    await until(()=>evaluate('!document.querySelector("#hh-extension-view")?.hasAttribute("aria-busy")'))
    assert.equal(await guestByHandle.get(browser).executeJavaScript('document.querySelector("#app").textContent'),"/app/browser?serial=1")
    await click(".hh-extension-tab-add")
    await click('[data-extension-id="github"].hh-extension-home-entry')
    await until(()=>requests.length===2&&guestByHandle.size===2)
    const git=[...guestByHandle.keys()][1]
    const gitView=window.contentView.children.find(v=>v.webContents===guestByHandle.get(git))
    await until(()=>gitView.getVisible()&&gitView.getBounds().width>100&&gitView.getBounds().height>100)
    // The native compositor is above the Host DOM. Its rectangle must stay
    // inside the original panel stroke, including at fractional zoom.
    for(const zoom of [1,1.25]){
      window.webContents.setZoomFactor(zoom)
      await until(async()=>{
        const frame=await evaluate(`(()=>{const panel=document.getElementById("hh-host-panel"),r=panel.getBoundingClientRect(),s=getComputedStyle(panel);return {left:r.left+parseFloat(s.borderLeftWidth),top:r.top+parseFloat(s.borderTopWidth),right:r.right-parseFloat(s.borderRightWidth),bottom:r.bottom-parseFloat(s.borderBottomWidth)}})()`)
        const b=gitView.getBounds()
        return gitView.getVisible()&&b.width>100&&b.height>100&&b.x>=Math.ceil(frame.left*zoom)&&b.y>=Math.ceil(frame.top*zoom)&&b.x+b.width<=Math.floor(frame.right*zoom)&&b.y+b.height<Math.floor(frame.bottom*zoom)
      })
    }
    window.webContents.setZoomFactor(1)
    assert.equal(await guestByHandle.get(git).executeJavaScript('document.querySelector("#app").textContent'),"/app/github?serial=2")
    await until(()=>evaluate('!document.querySelector("#hh-extension-view")?.hasAttribute("aria-busy")'))
    await evaluate('[...document.querySelectorAll(".hh-extension-tab-select")].find(e=>e.textContent.includes("Browser")||e.textContent.includes("Tab mới")).click()')
    await until(()=>evaluate('!!document.querySelector("#hh-extension-view webview")'))
    assert.equal(guestByHandle.get(browser).isDestroyed(),false)
    await until(()=>!gitView.getVisible())
    await click("#hh-host-right-toggle")
    await until(()=>evaluate('document.getElementById("hh-host-panel").dataset.shellOpen==="false"'))
    await click("#hh-host-right-toggle")
    await until(()=>evaluate('!!document.querySelector("#hh-extension-view webview")'))
    await click('.hh-extension-tab[data-active="true"] .hh-extension-tab-close')
    await until(()=>closed.includes(browser))
    assert.equal(guestByHandle.get(browser).isDestroyed(),true)
    assert.deepEqual(remoteClosed,[{id:"browser",pageId:"page-1"}])
    assert.equal(guestByHandle.get(git).isDestroyed(),false)
    assert.deepEqual(requests,[{id:"browser"},{id:"github"}])
    assert.deepEqual(errors,[])
    assert.equal(await evaluate('document.documentElement.dataset.desktopStartupError'),undefined)
    console.log("PASS full production preload shell: first-frame dock width "+firstPaint.width+"px with blocked catalog, no Host skeleton during app open or document load, both app guests, switch/collapse/local X")
  }finally{releaseCatalog();releaseOpen();releaseDocument();await owner.clear().catch(()=>{});await client.close();window.destroy();server.close()}
}
app.whenReady().then(run).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
process.on("exit",()=>{try{rmSync(temp,{recursive:true,force:true})}catch{}})
