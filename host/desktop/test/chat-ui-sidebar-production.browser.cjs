/* Real Host/extension/sidebar integration. No mock rendering: these are the
 * compiled Host isolated preload, actual Antigravity/Codex React extension,
 * full Chat Workspace renderer, and real native WebContentsView process.
 * Only the backend conversation service uses an in-memory deterministic stub.
 * Usage: node test/chat-ui-sidebar-production.browser.cjs [--antigravity]
 */
const assert=require("node:assert/strict")
const {spawnSync,spawn}=require("node:child_process")
const {randomBytes,randomUUID}=require("node:crypto")
const {createServer}=require("node:http")
const {mkdirSync,readFileSync,writeFileSync,existsSync}=require("node:fs")
const {extname,join,resolve}=require("node:path")
const root=resolve(__dirname,"../../..")
if(!process.versions.electron){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE
  env.HH_TEST_FRONTEND_NODE=process.execPath
  const result=spawnSync(require("electron"),[__filename,...process.argv.slice(2)],{
    cwd:root,env,windowsHide:true,stdio:["ignore","pipe","pipe"],encoding:"utf8",timeout:65000,
  })
  if(result.stdout)process.stdout.write(result.stdout)
  if(result.stderr)process.stderr.write(result.stderr)
  if(result.error)console.error(result.error)
  if(process.argv.includes("--workspace-frontend")&&!result.stdout?.includes("PASS independent Workspace Frontend vendor:"))process.exit(1)
  process.exit(result.status??1)
}
const {buildSync}=require("esbuild")
const {app,BrowserWindow,ipcMain,desktopCapturer}=require("electron")
app.disableHardwareAcceleration()
app.on("window-all-closed",()=>{})
const vendorId=process.argv.includes("--antigravity")?"antigravity":"codex-gateway"
const independent=process.argv.includes("--workspace-frontend")
const vendorDir=vendorId==="antigravity"?"antigravity":"codex_gateway"
const vendorConversation={id:"vendor-source-1",title:"Source vendor conversation",
  repositoryPath:"D:/homegrowh_harness",chat_vendor:{extension_id:vendorId}}
const sidebarConversation={...vendorConversation,id:"sidebar-vendor-1",
  title:"Vendor-associated sidebar"}
const ordinaryConversation={id:"sidebar-ordinary-1",title:"Unrelated sidebar",
  repositoryPath:"D:/homegrowh_harness"}
const entry={id:vendorId,name:vendorId,description:vendorId,installed:true,
  version:"1.0",location:"Right Panel",icon:"terminal",
  capability:"models.register",view:"right.panel"}
if(independent){
  entry.icon=vendorId==="antigravity"?"asset:icon.svg":"codex"
  if(vendorId==="antigravity")entry.iconUrl="data:image/svg+xml;base64,"+readFileSync(join(root,"plugins/antigravity/icon.svg")).toString("base64")
}
const pass=value=>({value,error:null})
const fail=message=>({value:null,error:{source:"integration_test",
  operation:"native_sidebar",type:"dependency_error",message,data:[],causes:[]}})
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function until(fn,label,tries=240){
  let last
  for(let i=0;i<tries;i++){
    try{const value=await fn();if(value)return value;last=value}
    catch(cause){last=String(cause)}
    await sleep(40)
  }
  throw Error("Timed out "+label+"; last="+JSON.stringify(last))
}
async function run(){
  const temp=resolve(root,"host/desktop/.local/chat-ui-sidebar-production")
  mkdirSync(temp,{recursive:true})
  app.setPath("userData",resolve(temp,"profile-"+vendorId))
  const bundle=(src,dest)=>buildSync({entryPoints:[resolve(root,src)],
    bundle:true,format:"cjs",platform:"node",external:["electron","bun:sqlite"],
    loader:{".css":"text",".svg":"dataurl"},outfile:resolve(temp,dest)})
  bundle("host/desktop/src/desktop_preload.public.ts","preload.cjs")
  bundle("host/desktop/src/chat_surface_preload.public.ts","chat_surface_preload.cjs")
  bundle("host/desktop/src/workspace_frontend_preload.public.ts","workspace_frontend_preload.cjs")
  bundle("host/desktop/src/chat_surface_native.owner.ts","native.cjs")
  bundle("host/desktop/src/workspace_frontend_native.owner.ts","workspace-native.cjs")
  bundle("host/desktop/src/workspace_header_http.owner.ts","workspace-header-http.cjs")
  bundle("package/desktop_protocol/src/protocol.public.ts","protocol.cjs")
  const {registerChatSurfaceNativeOwner}=require(resolve(temp,"native.cjs"))
  const {createWorkspaceFrontendNativeOwner}=require(resolve(temp,"workspace-native.cjs"))
  const {startWorkspaceHeaderHttp}=require(resolve(temp,"workspace-header-http.cjs"))
  const {error,object,isChatUIProps,isChatUIAction}=require(resolve(temp,"protocol.cjs"))
  const nativePanelScript=buildSync({stdin:{contents:`
    import {createRoot} from "react-dom/client";
    import {createElement} from "react";
    import {NativeChatPanel} from ${JSON.stringify(resolve(root,"workspace-frontend/src/ui/native_surface.tsx"))};
    const roots=new Map();
    window.mountProductionNativePanel=(conversation,surface)=>{
      let root=roots.get(surface.surfaceId);
      if(!root){root=createRoot(document.createElement("div"));roots.set(surface.surfaceId,root)}
      root.render(createElement(NativeChatPanel,{request:{...surface,surfaceId:"hh-chat-vendor:"+conversation.id+":"+surface.surfaceId,
        conversationId:conversation.id,kind:"vendor"},
        onFailure:cause=>{window.productionProbe.nativeFailure=cause}}));
    };
  `,resolveDir:resolve(root,"plugins/chat-workspace"),loader:"tsx"},bundle:true,
    platform:"browser",format:"iife",jsx:"automatic",write:false,
    alias:{react:resolve(root,"plugins/chat-workspace/node_modules/react"),
      "react-dom":resolve(root,"plugins/chat-workspace/node_modules/react-dom")},
  }).outputFiles[0].text
  const assets={
    "/vendor/":resolve(root,"plugins",vendorDir,"dist"),
    "/chat/":resolve(root,"plugins/chat-workspace/dist/desktop"),
  }
  const scripts={
    "/host.html":`<!doctype html><html><head><meta charset="utf-8"></head>
      <body style="margin:0"><div class="desktop-titlebar"></div><div id="root"></div>
      <script>window.productionProbe={opened:{},closed:[]}</script><script src="/native-panel.js"></script></body></html>`,
    "/native-panel.js":nativePanelScript,
    "/fake/embedded.js":`window.hostViewRegistry.register({extensionId:"chat-workspace",
      viewIds:["workspace"],mount({runtimeId}){
        document.getElementById(runtimeId).dataset.fakeWorkspace="true";
        return()=>{};
      }});`,
    "/fake/embedded.css":readFileSync(resolve(root,"plugins/chat-workspace/dist/desktop/runtime.public.css")),
  }
  const requests=[]
  const server=createServer(async(request,response)=>{
    const name=new URL(request.url,"http://127.0.0.1").pathname
    const json=value=>{response.writeHead(200,{"Content-Type":"application/json"});response.end(JSON.stringify(pass(value)))}
    if(name==="/vendor/accounts" || name==="/vendor/state"){
      json({accounts:[],activeAccountId:null,running:true,verified:true});return;
    }
    if(name==="/chat/fonts"){json([]);return}
    if(name==="/chat/events"){
      response.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store"});
      response.write(": native UI test\n\n");return;
    }
    if(name==="/chat/api"){
      const chunks=[];for await(const chunk of request)chunks.push(chunk);
      const {request:input}=JSON.parse(Buffer.concat(chunks).toString());
      requests.push(input)
      const conversations=[vendorConversation,sidebarConversation,ordinaryConversation];
      let value=true;
      if(input.method==="bootstrap")value={conversations,selectedId:independent?ordinaryConversation.id:vendorConversation.id,
        models:[{model_id:"fixture",name:"Electron fixture",extension_id:vendorId,context_limit:8192,reasoning_efforts:[]}],
        activeModelId:"fixture",accessOptions:[{id:"none",filesystem_access:"read_write",network_access:"none"}],
        activeSends:[],pendingWorkspaceAccess:[],pendingExtensionDeploy:[]};
      else if(input.method==="open")value={model_id:"fixture"};
      else if(input.method==="resync")value={conversationId:input.conversationId,viewId:input.viewId,
        atTail:true,rows:[],activities:[],status:"",conversations};
      else if(input.method==="get_access")value="none";
      else if(input.method==="get_filesystem_mode")value="workspace_rw_ask";
      else if(input.method==="get_host_loopback")value=false;
      else if(input.method==="mcp_list")value={revision:0,servers:[]};
      else if(input.method==="activity_snapshot")value=[];
      else if(["get_read_only_folders","draft_queue_list","workspace_access_pending","extension_deploy_pending","terminal_unsandboxed_pending"].includes(input.method))value=[];
      json(value);return;
    }
    let data=scripts[name]
    if(data===undefined){
      for(const [prefix,dir] of Object.entries(assets)){
        if(!name.startsWith(prefix))continue
        const relative=name.slice(prefix.length)
        if(relative && !relative.includes("..") && !relative.includes("\\")
          && existsSync(join(dir,relative)))data=readFileSync(join(dir,relative))
        break
      }
    }
    if(data===undefined){response.writeHead(404);response.end("not found");return}
    const mime={".html":"text/html",".js":"application/javascript",
      ".css":"text/css",".svg":"image/svg+xml",".json":"application/json",
      ".woff2":"font/woff2"}[extname(name)]??"application/octet-stream"
    response.writeHead(200,{"Content-Type":mime,"Access-Control-Allow-Origin":"*"})
    response.end(data)
  })
  await new Promise(done=>server.listen(0,"127.0.0.1",done))
  const base=`http://127.0.0.1:${server.address().port}`
  let frontend,frontendEntry
  const controlToken=randomBytes(32).toString("hex")
  const headers={Authorization:"Bearer "+controlToken,"Content-Type":"application/json"}
  if(independent){
    frontend=spawn(process.env.HH_TEST_FRONTEND_NODE,[
      resolve(root,"workspace-frontend/server.mjs"),"--workspace-url",base+"/chat/index.html",
      "--assets",resolve(root,"workspace-frontend/dist"),"--control-token",controlToken,"--supervised"
    ],{windowsHide:true,stdio:["pipe","pipe","pipe"]})
    frontendEntry=await new Promise((done,reject)=>{
      const timer=setTimeout(()=>reject(Error("Frontend fixture startup timed out")),10000)
      let pending=""
      frontend.stdout.on("data",chunk=>{
        pending+=String(chunk)
        if(!pending.includes("\n"))return
        clearTimeout(timer)
        try{done(JSON.parse(pending.split("\n")[0]))}catch(e){reject(e)}
      })
      frontend.once("error",reject)
      frontend.once("exit",code=>{clearTimeout(timer);reject(Error("Frontend fixture exited "+code))})
      frontend.stderr.pipe(process.stderr)
    })
  }
  await app.whenReady()
  const win=new BrowserWindow({show:false,width:1320,height:860,
    webPreferences:{preload:resolve(temp,"preload.cjs"),contextIsolation:true,
      sandbox:true,nodeIntegration:false,webviewTag:true,backgroundThrottling:false}})
  const host=js=>win.webContents.executeJavaScript(js)
  const resultError=(cause,operation)=>({value:null,error:{
    source:"integration_test",operation,type:"dependency_error",
    message:String(cause?.message??cause),data:[],causes:[],
  }})
  const uiUpdates=[]
  const uiActions=[]
  const registerHandle=ipcMain.handle.bind(ipcMain)
  ipcMain.handle=(channel,callback)=>registerHandle(channel,async(...args)=>{
    const answer=await callback(...args)
    if(channel==="desktop:chat-surface-ui-state")
      uiUpdates.push({value:args[1],answer})
    if(channel==="desktop:chat-surface-ui-action")
      uiActions.push({event:args[1],answer})
    return answer
  })
  let owner
  let mainGuest
  let workspaceNative
  let navigationNative
  let stopHeader
  try{
    ipcMain.handle("desktop:workspace-entry",()=>pass({pluginId:"chat-workspace",
      url:base+"/fake/panel.html",embeddedScript:"embedded.js",embeddedStyle:"embedded.css",
      ...(independent?{independentFrontend:true}:{})}))
    if(independent){
      workspaceNative=createWorkspaceFrontendNativeOwner(win,{
        url:frontendEntry.url,partition:"fixture-workspace-frontend",
        preload:resolve(temp,"workspace_frontend_preload.cjs"),
        failed:cause=>console.error(cause)
      })
      mainGuest=workspaceNative.guest
      navigationNative=createWorkspaceFrontendNativeOwner(win,{
        url:frontendEntry.navigationUrl,partition:"fixture-workspace-frontend",
        preload:resolve(temp,"workspace_frontend_preload.cjs"),
        failed:cause=>console.error(cause)
      })
      const navigationGuest=navigationNative.guest
      ipcMain.handle("desktop:application-layout",(event,rect)=>{
        assert.equal(event.sender,win.webContents)
        navigationNative.geometry(rect.navigation)
        return pass(workspaceNative.geometry(rect.chat))
      })
      const pending=new Map()
      ipcMain.handle("desktop:workspace-frontend-vendor",(event,request)=>{
        assert.ok(event.sender===mainGuest || (event.sender===navigationGuest && ["chrome-update","icon-catalog"].includes(request.action)))
        const requestId=randomUUID()
        return new Promise(done=>{pending.set(requestId,done);win.webContents.send("desktop:workspace-frontend-vendor",{...request,requestId})})
      })
      ipcMain.on("desktop:workspace-frontend-vendor-result",(event,id,result)=>{
        assert.equal(event.sender,win.webContents)
        const done=pending.get(id);pending.delete(id);done?.(result)
      })
      const readyGuests=new Set()
      ipcMain.on("desktop:workspace-frontend-ready",(event,ready)=>{
        if(ready)readyGuests.add(event.sender.id)
        if(!ready || readyGuests.size===2)win.webContents.send("desktop:workspace-frontend-ready",ready)
        if(ready&&event.sender===mainGuest&&!stopHeader)stopHeader=startWorkspaceHeaderHttp({
          origin:frontendEntry.origin,token:controlToken,
          receive:state=>win.webContents.send("desktop:workspace-frontend-header-state",state),
          failed:cause=>console.error(cause)
        })
      })
      ipcMain.on("desktop:workspace-frontend-chrome",(event,value)=>{
        assert.equal(event.sender,win.webContents)
        mainGuest.send("desktop:workspace-frontend-chrome",value)
        navigationGuest.send("desktop:workspace-frontend-chrome",value)
      })
      ipcMain.on("desktop:workspace-frontend-icon-catalog-changed",event=>{
        assert.equal(event.sender,win.webContents)
        navigationGuest.send("desktop:workspace-frontend-icon-catalog-changed")
      })
      ipcMain.on("desktop:workspace-frontend-overview-present",(event,value)=>{
        assert.equal(event.sender,win.webContents)
        mainGuest.send("desktop:workspace-frontend-overview-present",value)
      })
      ipcMain.handle("desktop:workspace-frontend-navigation",()=>pass({revision:0,visible:true}))
    }
    ipcMain.handle("desktop:host-search-history",()=>pass([]))
    ipcMain.handle("desktop:app-update",()=>pass({phase:"idle",version:"0.2.0",progress:0}))
    ipcMain.handle("desktop:copy-text",()=>pass(true))
    ipcMain.handle("desktop:update-native-overlay",()=>pass(true))
    ipcMain.handle("desktop:extension-command",(_event,request)=>{
      if(request?.method==="list")return pass([entry])
      if(request?.method==="open")return pass({extensionId:vendorId,
        reused:false,assetUrl:base+"/vendor/panel.html",
        script:"embedded.js",style:"embedded.css"})
      if(request?.method==="reuse")return pass(false)
      if(request?.method==="clear"||request?.method==="close")return pass(true)
      if(request?.method==="vendor_conversation"){
        if(request.action==="authorize"){
          const choice=request.conversationId===sidebarConversation.id
            ? sidebarConversation:request.conversationId===vendorConversation.id
              ? vendorConversation:ordinaryConversation
          return pass(choice)
        }
        if(request.action==="title")return pass(vendorConversation.title)
        if(request.action==="query"||request.action==="list")return pass([vendorConversation])
        if(request.action==="repositories")return pass([{path:"D:/homegrowh_harness",name:"repo"}])
        if(request.action==="create")return pass({conversationId:vendorConversation.id})
      }
      return fail("Unexpected extension command "+JSON.stringify(request))
    })
    win.setPosition(-1700,-1700);win.showInactive()
    owner=registerChatSurfaceNativeOwner({window:win,protocol:{error,object,
      isChatUIProps,isChatUIAction},
      url:()=>base+"/chat/index.html",resultError,
      ...(independent?{spawnFrontend:async conversationId=>{
        const response=await fetch(frontendEntry.origin+"/v1/surfaces",{method:"POST",headers,body:JSON.stringify({conversationId})})
        assert.equal(response.status,201)
        const receipt=await response.json()
        return {url:receipt.url,close:async()=>{
          const deleted=await fetch(frontendEntry.origin+"/v1/surfaces/"+receipt.surfaceId,{method:"DELETE",headers})
          assert.equal(deleted.status,204)
        }}
      }}:{}),
      assertParentSender(event){
        if(event.sender!==win.webContents||
          event.senderFrame!==win.webContents.mainFrame)throw Error("Unexpected Host IPC")
      }})
    win.webContents.on("console-message",event=>{
      if(event.level==="error" || event.level>1)console.log("HOST",String(event.message).slice(0,350))
    })
    await win.loadURL(base+"/host.html")
    if(independent){
      await until(()=>mainGuest?.executeJavaScript('document.documentElement.dataset.desktopReady==="true"'),"independent main guest")
      assert.equal(await host('document.querySelector("#hh-host-workspace webview, #hh-host-workspace .left-panel, #hh-host-workspace .hh-chat-container")===null'),true)
      assert.ok(win.contentView.children.includes(workspaceNative.view))
      assert.ok(win.contentView.children.includes(navigationNative.view))
      const vendorSelector = '.hh-vendor-navigation-icon[aria-label="' + vendorId + '"]'
      await until(()=>navigationNative.guest.executeJavaScript(`Array.from(document.querySelectorAll(${JSON.stringify(vendorSelector)})).some(slot=>{
        const image=slot.querySelector("img.extension-asset-icon"),svg=slot.querySelector("svg.icon");
        return slot.textContent.trim()!=="◇" && (${JSON.stringify(vendorId)}==="antigravity"
          ? image?.src===${JSON.stringify(entry.iconUrl ?? "")} && image.complete && image.naturalWidth>0
          : svg?.getAttribute("viewBox")==="-1 -1 26 26" && !!svg.querySelector("path")?.getAttribute("d"));
      })`),"original vendor navigation icon")
      entry.icon = "git"
      delete entry.iconUrl
      await host('window.dispatchEvent(new Event("hh:extension-catalog-changed"));true')
      await until(()=>navigationNative.guest.executeJavaScript(`Array.from(document.querySelectorAll(${JSON.stringify(vendorSelector)})).some(slot=>slot.querySelector("svg")?.getAttribute("viewBox")==="1 1 22 22")`),"vendor icon catalog refresh")
      await until(()=>host('!!document.querySelector("#hh-host-chat-header h1")?.textContent'),"Host title from frontend endpoint")
      assert.equal(await mainGuest.executeJavaScript('!!document.querySelector(".chat-header,#hh-host-right-toggle,#hh-overview-toggle")'),false)
      await until(()=>navigationNative.guest.executeJavaScript('!!document.getElementById("hh-host-update-button")&&!document.getElementById("hh-host-update-button").disabled'),"navigation update icon ready")
      await host('document.getElementById("hh-host-right-toggle").click();true')
      await until(()=>host('document.getElementById("hh-host-panel").dataset.shellOpen==="true"'),"Host right icon opens Host panel")
      await host('document.getElementById("hh-host-right-toggle").click();true')
      await until(()=>host('document.getElementById("hh-host-panel").dataset.shellOpen==="false"'),"Host right icon closes panel")
      await mainGuest.executeJavaScript(`window.desktopNative.vendorConversations.open(${JSON.stringify(vendorConversation)})`)
      const native=await until(()=>Promise.resolve(win.contentView.children.find(v=>v.webContents?.getURL().includes("hh_chat_surface="))),"spawned vendor guest")
      assert.notEqual(new URL(native.webContents.getURL()).origin,frontendEntry.origin)
      assert.notEqual(new URL(native.webContents.getURL()).origin,base)
      const context=await native.webContents.executeJavaScript("window.hhChatSurface.context()")
      assert.equal(context.conversationId,vendorConversation.id)
      await until(()=>native.webContents.executeJavaScript('!!document.querySelector(".hh-chat-container") && !!document.querySelector("[data-chat-ui-pill]")'),"vendor ChatContainer and native pill")
      assert.equal(await native.webContents.executeJavaScript('typeof window.desktopNative.requestChat'),"undefined")
      assert.ok(requests.some(r=>r.method==="open"&&r.conversationId===vendorConversation.id&&r.secondary===true))
      const childUrl=native.webContents.getURL()
      const childContents=native.webContents
      await host('document.querySelector(".hh-extension-tab[data-active=true] .hh-extension-tab-close")?.click();true')
      await until(()=>Promise.resolve(childContents.isDestroyed()),"extension tab releases native child")
      await until(async()=>!await fetch(childUrl).then(()=>true,()=>false),"surface HTTP process exits")
      assert.ok(requests.some(r=>r.method==="release_view"&&r.conversationId===vendorConversation.id))
      console.log("PASS independent Workspace Frontend vendor:",vendorId,"spawned native surface, actual pill, release")
      return
    }
    await until(()=>host('document.querySelector("#hh-host-workspace-content")?.dataset.fakeWorkspace==="true"'),
      "Host workspace contribution")
    await host('window.desktopNative.setLayoutState({panel:"ready",rail:true});true')
    await host(`window.desktopNative.vendorConversations.register({
      open(conversation,surface){
        window.mountProductionNativePanel(conversation,surface);
        return Promise.resolve();
      },close(id){window.productionProbe.closed.push(id)}
    });true`)
    const activation=host(`window.desktopNative.vendorConversations.open(
      ${JSON.stringify(vendorConversation)}).then(()=>({ok:true}),
      e=>({ok:false,error:String(e?.message??e)}))`)
    await until(()=>host('!!document.querySelector(".hh-vendor-pill")'),
      "real React vendor ChatUI contribution")
    assert.equal((await activation).ok,true)
    const original=await until(()=>Promise.resolve(win.contentView.children.find(v=>v.webContents)),
      "original vendor guest")
    const originalPid=await until(()=>Promise.resolve(original.webContents.getOSProcessId()),"original renderer OS process starts")
    await until(()=>Promise.resolve(original.getVisible()),"original nested native geometry visible")
    const originalPill=async()=>original.webContents.executeJavaScript(`({
      pill:!!document.querySelector("[data-chat-ui-pill]"),
      slot:document.documentElement.dataset.hhChatIsolatedKind,
    })`)
    await sleep(700)
    const originalProof=await originalPill()
    win.setPosition(10,10);await sleep(180)
    const originalCapture=await original.webContents.capturePage()
    const originalImage=resolve(temp,"original-nested-"+vendorId+".png")
    writeFileSync(originalImage,originalCapture.toPNG())
    console.log("ORIGINAL NESTED VIEW",JSON.stringify({originalProof,image:originalImage,
      context:await original.webContents.executeJavaScript("window.hhChatSurface.context()"),
      uiUpdates:uiUpdates.map(u=>({slot:u.value.slotId,surface:u.value.surfaceId,count:u.value.snapshots.length}))}))
    win.setPosition(-1700,-1700)
    assert.equal(originalProof.pill,true,"REAL NativeChatPanel nested geometry slot must receive its outer UI owner")
    const click=async(contents,selector)=>{
      const point=await contents.executeJavaScript(`(()=>{
        const element=document.querySelector(${JSON.stringify(selector)});
        const box=element.getBoundingClientRect();
        const x=box.x+box.width/2,y=box.y+box.height/2;
        return {x,y,hit:element.contains(document.elementFromPoint(x,y))};
      })()`);
      assert.equal(point.hit,true,"real hit test must reach "+selector);
      win.setPosition(10,10);win.focus();contents.focus();await sleep(80);
      contents.sendInputEvent({type:"mouseMove",x:point.x,y:point.y});
      contents.sendInputEvent({type:"mouseDown",x:point.x,y:point.y,button:"left",clickCount:1});
      contents.sendInputEvent({type:"mouseUp",x:point.x,y:point.y,button:"left",clickCount:1});
    };
    const screenshot=async(contents,label)=>{
      win.setPosition(10,10);await sleep(180);
      const path=resolve(temp,label+"-"+vendorId+".png");
      writeFileSync(path,(await contents.capturePage()).toPNG());
      console.log("ELECTRON SCREENSHOT",path);
      const sources=await desktopCapturer.getSources({types:["window"],thumbnailSize:{width:1600,height:1100}});
      const source=sources.find(item=>item.id===win.getMediaSourceId());
      assert.ok(source && !source.thumbnail.isEmpty(),"OS compositor must capture the actual Electron test window");
      const composite=resolve(temp,label+"-window-"+vendorId+".png");
      writeFileSync(composite,source.thumbnail.toPNG());
      console.log("OS COMPOSITED ELECTRON WINDOW",composite);
    };
    await click(original.webContents,".hh-native-vendor-brand");
    await until(()=>original.webContents.executeJavaScript('document.querySelector("[data-chat-ui-pill]")?.dataset.expanded==="true"'),
      "real nested native brand click expands the extension's pill");
    await screenshot(original.webContents,"chat-expanded");
    await click(original.webContents,'[data-tab-value="accounts"]');
    await until(()=>host('!!document.querySelector(".cw-account-tab:not([hidden]), .ag-account-tab:not([hidden])")'),
      "native account tab routes to original extension controller");
    await until(()=>Promise.resolve(!original.getVisible()),"account view hides native chat instead of occluding its controls");
    await screenshot(win.webContents,"accounts-host");
    await click(win.webContents,'.hh-vendor-pill [data-tab-value="navigation"]');
    await until(()=>host('!!document.querySelector(".cw-conversations-overlay:not([hidden]), .ag-conversations-overlay:not([hidden])")'),
      "navigation tab is visible in Host renderer");
    await screenshot(win.webContents,"navigation-host");
    await click(win.webContents,'.hh-vendor-pill [data-tab-value="chat"]');
    await until(()=>Promise.resolve(original.getVisible()),"returning to chat restores same native view");
    await until(()=>original.webContents.executeJavaScript('!!document.querySelector("[data-chat-ui-pill]")'),"pill remains after tab cycle");
    await screenshot(original.webContents,"chat-restored");
    assert.equal(original.webContents.getOSProcessId(),originalPid,"tab cycle cannot recreate native renderer");
    win.setPosition(-1700,-1700);
    await host(`window.desktopNative.pages.register("chat-workspace", command=>{
      if(command.action!=="activate")return;
      const page=document.getElementById(command.slotId);
      const isVendor=command.pageId==="sidebar-vendor-1";
      const slot=document.createElement("section");
      slot.id=isVendor?"production-sidebar-vendor":"production-sidebar-ordinary";
      if(page.querySelector("#"+slot.id))return;
      slot.style.cssText="position:absolute;inset:0;width:100%;height:100%;overflow:hidden";
      page.append(slot);
      const descriptor=isVendor
        ?{surfaceId:"side-vendor",slotId:slot.id,kind:"sidebar",
          conversationId:"sidebar-vendor-1",vendorExtensionId:${JSON.stringify(vendorId)}}
        :{surfaceId:"side-ordinary",slotId:slot.id,kind:"sidebar",
          conversationId:"sidebar-ordinary-1"};
      window.productionProbe.opened[command.pageId]=window.desktopNative.chatSurfaces.open(
        descriptor).then(()=>({ok:true}),e=>({ok:false,error:String(e?.message??e)}));
    });
    window.desktopNative.pages.open("chat-workspace",
      {id:"sidebar-vendor-1",title:"Vendor-associated sidebar"});true`)
    const openVendorSidebar=await until(()=>host('window.productionProbe.opened["sidebar-vendor-1"]'),
      "sidebar vendor page ready")
    assert.equal(openVendorSidebar.ok,true,"Host must authorize associated sidebar "+JSON.stringify(openVendorSidebar))
    const tab=await host(`({
      title:document.querySelector('.hh-extension-tab[data-active="true"] .hh-extension-tab-title-text')?.textContent,
      page:document.querySelector(".hh-owner-page:not([hidden])")?.id,
      source:document.querySelectorAll(".hh-vendor-pill").length,
      originalHidden:document.getElementById("hh-extension-view")?.hidden
    })`)
    assert.equal(tab.title,"Vendor-associated sidebar")
    assert.ok(tab.page,"must be the actual selected Host right-panel page")
    assert.equal(tab.source,1,"only one real React vendor controller may exist")
    assert.equal(tab.originalHidden,true)
    const guest=await until(()=>Promise.resolve(win.contentView.children.find(v=>
      v.webContents && v.webContents!==original.webContents)),"native associated sidebar")
    const child=guest.webContents
    const state=()=>child.executeJavaScript(`({
      kind:document.documentElement.dataset.hhChatIsolatedKind,
      pill:document.querySelector(".hh-native-vendor-brand")?.parentElement?.dataset.expanded,
      icons:document.querySelectorAll(".hh-native-vendor-brand svg, .hh-native-vendor-tabs svg").length
    })`)
    let before
    try {
      before=await until(async()=>{
        const value=await state()
        return value.kind==="sidebar"&&value.icons===4?value:null
      },"native sidebar receives real provider ChatUI snapshot",100)
    }catch(cause){
      console.log("SIDEBAR PRODUCTION CHAT UI FAILURE",JSON.stringify({
        guest:await state(),
        guestBody:await child.executeJavaScript("document.body?.textContent?.slice(0,250)"),
        actualSource:await host(`({
          reactPill:document.querySelector(".hh-vendor-pill")?.outerHTML.slice(0,250),
          tab:document.querySelector(".hh-extension-tab[data-active=true]")?.textContent,
          sourceCount:document.querySelectorAll(".hh-vendor-pill").length
        })`),
        mainUIState:uiUpdates.map(value=>({
          vendor:value.value?.extensionId,
          count:value.value?.snapshots?.length,
          id:value.value?.snapshots?.[0]?.id,
          error:value.answer?.error?.message,
        })),
      }))
      throw cause
    }
    assert.equal(guest.getVisible(),true)
    assert.equal(original.getVisible(),false)
    const guestPid=child.getOSProcessId()
    const hit=await child.executeJavaScript(`(()=>{
      const box=document.querySelector(".hh-native-vendor-brand").getBoundingClientRect();
      const x=box.x+box.width/2,y=box.y+box.height/2;
      const element=document.elementFromPoint(x,y);
      return {x,y,bounds:box.toJSON(),
        hitTag:element?.tagName,hitClass:element?.getAttribute("class"),
        hitOwns:!!element?.closest(".hh-native-vendor-brand")}
    })()`)
    console.log("SIDEBAR CDP TARGET",JSON.stringify(hit))
    await child.executeJavaScript(`(()=>{
      window.__testPointerEvents=[];
      for(const type of ["pointerdown","pointerup","click"])
        document.addEventListener(type,event=>window.__testPointerEvents.push({
          type,target:event.target?.className}),true);
    })()`)
    // Chromium drops CDP Input events for WebContentsView compositors whose
    // parent BrowserWindow is entirely outside every physical display.
    // Briefly expose the test-only window without activating it, then restore
    // its offscreen position after the two pointer events and screenshot.
    win.setPosition(10,10)
    await sleep(180)
    const debuggerSession=child.debugger;debuggerSession.attach("1.3")
    try{
      await debuggerSession.sendCommand("Input.dispatchMouseEvent",
        {type:"mousePressed",x:hit.x,y:hit.y,button:"left",buttons:1,clickCount:1})
      await debuggerSession.sendCommand("Input.dispatchMouseEvent",
        {type:"mouseReleased",x:hit.x,y:hit.y,button:"left",buttons:0,clickCount:1})
      const capture=await debuggerSession.sendCommand("Page.captureScreenshot",
        {format:"png",fromSurface:true,captureBeyondViewport:false})
      const name=resolve(temp,"vendor-sidebar-"+vendorId+".png")
      writeFileSync(name,Buffer.from(capture.data,"base64"))
      console.log("Real vendor-associated native sidebar screenshot:",name)
    }finally{
      if(debuggerSession.isAttached())debuggerSession.detach()
      win.setPosition(-1700,-1700)
    }
    const cdpPointerEvents=await child.executeJavaScript("window.__testPointerEvents.length")
    if(cdpPointerEvents===0){
      // CDP may not deliver hardware input for a background test window; the
      // Electron-native input path uses the actual focused guest compositor.
      win.setPosition(10,10)
      win.focus()
      child.focus()
      await sleep(120)
      child.sendInputEvent({type:"mouseMove",x:hit.x,y:hit.y})
      child.sendInputEvent({type:"mouseDown",x:hit.x,y:hit.y,button:"left",clickCount:1})
      child.sendInputEvent({type:"mouseUp",x:hit.x,y:hit.y,button:"left",clickCount:1})
      await sleep(100)
      win.setPosition(-1700,-1700)
      const inputEvents=await child.executeJavaScript("window.__testPointerEvents")
      assert.ok(inputEvents.some(event=>event.type==="pointerdown") &&
        inputEvents.some(event=>event.type==="click"),
        "Native WebContents.sendInputEvent must deliver real pointerdown/click to the vendor pill")
    }
    try {
      await until(async()=>(await state()).pill!==before.pill,
        "CDP real click routes back to the original React ChatUI lease",90)
    }catch(cause){
      console.log("SIDEBAR ACTION PATH FAILURE",JSON.stringify({
        guest:await state(),before,uiActions,
        pointerEvents:await child.executeJavaScript("window.__testPointerEvents"),
        source:await host(`({
          expanded:document.querySelector(".hh-vendor-pill")?.dataset.expanded,
          present:!!document.querySelector(".hh-vendor-pill"),
          ownerHidden:document.getElementById("hh-extension-view")?.hidden,
          tab:document.querySelector(".hh-extension-tab[data-active=true]")?.textContent
        })`),
        nativeStateEvents:uiUpdates.map(update=>({
          vendor:update.value?.extensionId,count:update.value?.snapshots?.length,
          error:update.answer?.error?.message,instance:update.value?.snapshots?.[0]?.instanceId,
        })),
      }))
      throw cause
    }
    const snapshots=await child.executeJavaScript(`new Promise(resolve=>{
      let cleanup=()=>{};
      cleanup=window.hhChatSurface.onUI(values=>{
        if(values.length){resolve(values);setTimeout(cleanup,0)}
      })
    })`)
    assert.equal(snapshots.length,1)
    await child.executeJavaScript(`window.hhChatSurface.uiAction(
      ${JSON.stringify({id:snapshots[0].id,instanceId:snapshots[0].instanceId,
        intent:{action:"select",value:"accounts"}})})`)
    await until(()=>host(`document.querySelector(
      '.hh-extension-tab[data-active="true"] .hh-extension-tab-title-text'
    )?.textContent!=="Vendor-associated sidebar"`),
    "select from sidebar returns to the vendor's original extension tab")
    assert.equal(child.getOSProcessId(),guestPid)
    assert.equal(win.contentView.children.length,2,"no duplicated vendor/session renderer")
    await host(`window.desktopNative.pages.open("chat-workspace",
      {id:"sidebar-ordinary-1",title:"Unrelated sidebar"});true`)
    assert.equal((await until(()=>host('window.productionProbe.opened["sidebar-ordinary-1"]'),
      "ordinary sidebar ready")).ok,true)
    const plain=await until(()=>Promise.resolve(win.contentView.children.find(v=>
      v.webContents!==original.webContents&&v.webContents!==child)),
      "unrelated sidebar native guest")
    assert.equal(await plain.webContents.executeJavaScript(
      'document.querySelector(".hh-native-vendor-brand")===null'),true,
      "ordinary sidebar must not show a vendor UI")
    const rejected=await host(`(()=>{
      const page=document.querySelector(".hh-owner-page:not([hidden])");
      const slot=document.createElement("section");
      slot.id="forged-vendor-slot";slot.style.cssText="position:absolute;inset:0";
      page.append(slot);
      return window.desktopNative.chatSurfaces.open({
        surfaceId:"forged-vendor",slotId:slot.id,conversationId:"sidebar-ordinary-1",
        kind:"sidebar",vendorExtensionId:${JSON.stringify(vendorId)}
      }).then(()=>({ok:true}),e=>({ok:false,error:String(e?.message??e)}))
    })()`)
    assert.equal(rejected.ok,false,"unassociated ordinary sidebar must fail vendor authorization")
    assert.equal(original.webContents.getOSProcessId(),originalPid)
    assert.equal(win.contentView.children.length,3,"forged association cannot allocate another renderer")
    console.log("PASS actual Host tab sidebar vendor ChatUI:",vendorId,
      "native button action, select, ordinary-sidebar negative, forged ID rejected, no duplicate Session")
  }finally{
    stopHeader?.()
    workspaceNative?.close()
    navigationNative?.close()
    win.destroy()
    owner?.destroy()
    if(frontend && frontend.exitCode===null){
      frontend.stdin.end()
      await new Promise(done=>{const timer=setTimeout(()=>{frontend.kill();done()},8000);frontend.once("exit",()=>{clearTimeout(timer);done()})})
    }
    server.closeAllConnections()
    await new Promise(done=>server.close(done))
  }
}
void run().then(()=>app.exit(0),cause=>{console.error(cause);app.exit(1)})
