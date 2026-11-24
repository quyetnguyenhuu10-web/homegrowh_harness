/* Real Electron integration: the exact Demo B architecture, WebContentsView,
 * with a separate sandboxed Chat Workspace renderer process for every chat. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { createServer } = require("node:http")
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs")
const { resolve } = require("node:path")

const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("electron"), [__filename], {
    cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 35000,
  })
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const { buildSync, transformSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.disableHardwareAcceleration()

async function run() {
  const temp = resolve(root, "host/desktop/.local/chat-surface-native-test")
  mkdirSync(temp, { recursive: true })
  // Inject the REAL generic ChatUI renderer into this minimal child. No
  // vendor-specific rendering/DOM imitation is used by the fixture.
  const uiSource = readFileSync(resolve(root,
    "package/chat-workspace/src/ui/native_chat_ui.ts"), "utf8")
    .replace(/^import type[^\n]*\n/gm,"").replace(/^export /gm,"")
  const uiScript = transformSync(uiSource,{loader:"ts"}).code
  const compiled = buildSync({
    entryPoints: [resolve(root, "host/desktop/src/chat_surface_native.owner.ts")],
    platform: "node", format: "cjs", bundle: true, write: false, external: ["electron"],
  }).outputFiles[0].contents
  writeFileSync(resolve(temp, "chat_surface_native.owner.cjs"), compiled)
  // Exercise the actual protocol owner rather than supplying a test-only
  // error implementation. The native owner now requires these typed ports.
  const protocolBytes = buildSync({
    entryPoints: [resolve(root, "package/desktop_protocol/src/protocol.public.ts")],
    platform: "node", format: "cjs", bundle: true, write: false,
  }).outputFiles[0].contents
  writeFileSync(resolve(temp, "desktop_protocol.cjs"), protocolBytes)
  const { error, object, isChatUIProps, isChatUIAction } = require(resolve(temp, "desktop_protocol.cjs"))
  buildSync({ entryPoints: [resolve(root, "host/desktop/src/chat_surface_preload.public.ts")],
    platform: "node", format: "cjs", bundle: true, external: ["electron"],
    outfile: resolve(temp, "chat_surface_preload.cjs") })
  writeFileSync(resolve(temp, "parent_preload.cjs"),
    'const{contextBridge,ipcRenderer}=require("electron");' +
    'const actions=[];const uiActions=[];const promotions=[];' +
    'ipcRenderer.on("desktop:chat-surface-promoted",(_event,value)=>promotions.push(value));' +
    'ipcRenderer.on("desktop:chat-surface-overview-action",(_event,action)=>actions.push(action));' +
    'ipcRenderer.on("desktop:chat-surface-ui-action",(_event,action)=>uiActions.push(action));' +
    'contextBridge.exposeInMainWorld("nativeTest",{' +
      'invoke:(name,...args)=>ipcRenderer.invoke(name,...args),' +
      'overviewActions:()=>actions,uiActions:()=>uiActions,promotions:()=>promotions});')

  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    if (new URL(request.url, "http://127.0.0.1").pathname === "/parent.html") {
      response.end('<!doctype html><html><body><div id="host">Host Frame</div></body></html>')
      return
    }
    response.end(`<!doctype html><html><body style="margin:0;background:#171717">
      <div id="title">Independent Chat Workspace</div>
      <div id="scroller" style="width:100%;height:80px;overflow-y:scroll">
        <div id="inner" style="height:400px;width:calc(100% - var(--hh-overview-inline-reserve,0px))">History</div>
      </div>
      <script>${uiScript}</script>
      <script>
      window.hhChatSurface.context().then(async context=>{
        document.body.dataset.conversationId=context.conversationId;
        window.stopNativeChatUI=installNativeChatUI(
          window.hhChatSurface.onUI,window.hhChatSurface.uiAction,
          cause=>document.body.dataset.uiError=String(cause));
        window.hhChatSurface.onOverviewReserve(px=>{
          document.documentElement.style.setProperty("--hh-overview-inline-reserve",px+"px");
          document.body.dataset.reserve=String(px);
        });
        window.hhChatSurface.onOverviewPresentation(value=>{
          document.body.dataset.mirrorVisible=String(value.visible);
          document.body.dataset.mirrorContent=value.html;
        });
        window.hhChatSurface.onUI(values=>{
          document.body.dataset.chatUI=JSON.stringify(values);
        });
        window.hhChatSurface.onBeforeClose(async()=>{
          await new Promise(done=>setTimeout(done,80));
          document.body.dataset.released="yes";
        });
        if (context.conversationId === "delayed-child") {
          // Simulate a renderer whose React bundle finishes after its lease
          // has expired. Late readiness must never revive an abandoned view.
          setTimeout(()=>window.hhChatSurface.ready().catch(
            cause=>document.body.dataset.lateReadyRejected=String(cause)), 800);
        } else {
          await window.hhChatSurface.ready();
        }
      }).catch(cause=>document.body.dataset.error=String(cause))
      </script></body></html>`)
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const base = `http://127.0.0.1:${server.address().port}`
  await app.whenReady()
  const parent = new BrowserWindow({ show: false, width: 1024, height: 720,
    webPreferences: { preload: resolve(temp, "parent_preload.cjs"),
      sandbox:true, contextIsolation:true, nodeIntegration:false, backgroundThrottling:false } })
  const attacker = new BrowserWindow({ show:false,
    webPreferences:{ preload: resolve(temp,"parent_preload.cjs"),
      sandbox:true, contextIsolation:true, nodeIntegration:false } })
  const { registerChatSurfaceNativeOwner } = require(resolve(temp, "chat_surface_native.owner.cjs"))
  let owner
  parent.webContents.on("console-message",details=>console.log("PARENT CONSOLE",String(details.message??details).slice(0,450)))
  parent.webContents.on("preload-error",(_event,_path,error)=>console.error("PARENT PRELOAD",error))
  const invoke = (win, channel, ...args) =>
    win.webContents.executeJavaScript(`window.nativeTest.invoke(${JSON.stringify(channel)},...${JSON.stringify(args)})`)
  try {
    parent.setPosition(-1800,-1800)
    parent.show()
    await Promise.all([parent.loadURL(base+"/parent.html"), attacker.loadURL(base+"/parent.html")])
    owner = registerChatSurfaceNativeOwner({
      protocol: { error, object, isChatUIProps, isChatUIAction },
      window:parent, url:()=>base+"/child.html",
      assertParentSender(event) {
        if (event.sender!==parent.webContents || event.senderFrame!==parent.webContents.mainFrame)
          throw new Error("Unexpected parent renderer")
      },
      resultError:(cause,operation)=>({value:null,error:{
        source:"desktop",operation,type:"dependency_error",message:String(cause?.message??cause),
        data:Array.isArray(cause?.data)?cause.data:[],causes:[],
      }}),
    })
    const descriptor={surfaceId:"native-demo-b",slotId:"slot",conversationId:"chat-1",kind:"primary"}
    assert.ok((await invoke(attacker,"desktop:chat-surface-open",descriptor)).error)
    const allocated=await invoke(parent,"desktop:chat-surface-open",descriptor)
    assert.equal(allocated.error,null,JSON.stringify(allocated.error))
    assert.ok(allocated.value.partition.startsWith("temp:chat-surface-"))
    const view=parent.contentView.children.find(child=>child.webContents)
    assert.ok(view,"Main must attach a real WebContentsView to BrowserWindow.contentView")
    const child=view.webContents
    const geometry=await invoke(parent,"desktop:chat-surface-geometry",descriptor.surfaceId,
      {x:18,y:44,width:910,height:556,visible:true,borderRadius:16})
    assert.equal(geometry.error,null,JSON.stringify(geometry.error))
    assert.equal(geometry.value,true)
    assert.deepEqual(view.getBounds(),{x:18,y:44,width:910,height:556})
    assert.equal(view.getVisible(),true)
    const ready=await invoke(parent,"desktop:chat-surface-await-ready",descriptor.surfaceId)
    assert.equal(ready.error,null,JSON.stringify(ready.error))
    assert.notEqual(child.getOSProcessId(),parent.webContents.getOSProcessId(),
      "Real WebContentsView must run a renderer process distinct from Host")
    assert.equal(await child.executeJavaScript("document.body.dataset.conversationId"),"chat-1")
    assert.ok(Math.abs(await child.executeJavaScript("window.innerHeight")-556)<=2,
      "Native renderer must fill its real bounds, without 150px iframe shrink")
    // Right Panel and vendor extension embeds use exactly the same Demo B
    // process boundary, not a React Portal in the Host renderer.
    const siblingPids = [child.getOSProcessId()]
    for (const kind of ["sidebar", "vendor", "vendor-sidebar"]) {
      const sibling = { surfaceId:"native-"+kind, slotId:"slot-"+kind,
        conversationId:"chat-"+kind, kind:kind==="vendor-sidebar"?"sidebar":kind,
        ...(kind==="vendor-sidebar" ? {vendorExtensionId:"codex-gateway"} : {}) }
      const grant = await invoke(parent,"desktop:chat-surface-open",sibling)
      assert.equal(grant.error,null,JSON.stringify(grant.error))
      const icon="data:image/svg+xml,"+encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="M1 1h22v22H1z"/></svg>')
      const snapshot={id:"mode-switcher",instanceId:"instance-1",placement:"chat.overlay",
        component:"mode-pill",props:{label:"Mode",expanded:true,x:120,y:80,value:"chat",
          brandIcon:icon,items:[{id:"chat",label:"Chat",icon},
            {id:"accounts",label:"Accounts",icon},
            {id:"navigation",label:"Navigation",icon}]}}
      const source={extensionId:"codex-gateway",
        ...(kind==="vendor"?{slotId:sibling.slotId}:{}),snapshots:[snapshot]}
      if (kind === "vendor" || kind === "vendor-sidebar") {
        assert.ok((await invoke(attacker,"desktop:chat-surface-ui-state",source)).error,
          "Foreign parent cannot publish declarative Chat UI")
        assert.ok((await invoke(parent,"desktop:chat-surface-ui-state",{
          ...source,snapshots:[{...snapshot,props:{...snapshot.props,
            brandIcon:"javascript:alert(1)"}}]})).error,"Reject unsafe icon payloads")
        assert.equal((await invoke(parent,"desktop:chat-surface-ui-state",source)).error,null)
      }
      const siblingView = parent.contentView.children.find(candidate =>
        candidate.webContents && ![child.getOSProcessId(),...siblingPids.slice(1)]
          .includes(candidate.webContents.getOSProcessId()))
      assert.ok(siblingView,"Right Panel/vendor must each allocate a WebContentsView")
      siblingView.webContents.on("console-message",details=>console.log("GUEST CONSOLE",String(details.message??details).slice(0,400)))
      const geometry=await invoke(parent,"desktop:chat-surface-geometry",sibling.surfaceId,
        {x:700,y:70,width:270,height:480,visible:true})
      assert.equal(geometry.error,null)
      assert.deepEqual(siblingView.getBounds(),{x:700,y:70,width:270,height:480},
        "Vendor guest must fill its entire Host slot with no retired 36px header reserve")
      const readySibling=await invoke(parent,"desktop:chat-surface-await-ready",sibling.surfaceId)
      assert.equal(readySibling.error,null,JSON.stringify(readySibling.error))
      siblingPids.push(siblingView.webContents.getOSProcessId())
      assert.equal(await siblingView.webContents.executeJavaScript("document.body.dataset.conversationId"),
        sibling.conversationId)
      assert.ok(Math.abs(await siblingView.webContents.executeJavaScript("window.innerHeight")-480)<=2,
        "Vendor's native chat viewport must retain the full Host slot height")
      if (kind === "vendor" || kind === "vendor-sidebar") {
        for(let retry=0;retry<40;retry++){
          if(await siblingView.webContents.executeJavaScript(
            'document.body.dataset.chatUI?.includes("mode-switcher")'))break
          await new Promise(done=>setTimeout(done,20))
        }
        const mirrored=JSON.parse(await siblingView.webContents.executeJavaScript(
          "document.body.dataset.chatUI"))
        assert.deepEqual(mirrored,[snapshot],"Ready guest must receive Host-owned declarative Chat UI")
        const dom=await siblingView.webContents.executeJavaScript(`({
          expanded:document.querySelector(".hh-native-vendor-brand")?.parentElement?.dataset.expanded,
          top:document.querySelector(".hh-native-vendor-brand")?.parentElement?.offsetTop,
          left:document.querySelector(".hh-native-vendor-brand")?.parentElement?.offsetLeft,
          visible:getComputedStyle(document.querySelector(".hh-native-vendor-brand").parentElement).display,
          icons:document.querySelectorAll(".hh-native-vendor-brand + .hh-native-vendor-tabs svg path").length
            + document.querySelectorAll(".hh-native-vendor-brand svg path").length,
          tabs:document.querySelectorAll(".hh-native-vendor-tabs [role=tab]").length,
        })`)
        assert.deepEqual(dom,{expanded:"true",top:80,left:120,visible:"flex",icons:4,tabs:3},
          "Real Chat Workspace mirror must paint SVG at the identical Host-native coordinates")
        // Capture the actual native guest renderer. An offscreen BrowserWindow
        // capturePage may omit its separate WebContentsView compositor entirely;
        // capturing guest.webContents verifies the layer that paints the pill.
        // The pill is 120px right and 80px down from the guest origin.
        // Chromium cannot capture a WebContentsView parked outside every
        // display's bounds; briefly expose the test fixture on the primary
        // display, then restore its offscreen test position.
        parent.setPosition(10,10)
        let screenshotBytes
        try {
          await new Promise(done=>setTimeout(done,160))
          const debugging=siblingView.webContents.debugger
          debugging.attach("1.3")
          try {
            await debugging.sendCommand("Page.enable")
            const frame=await debugging.sendCommand("Page.captureScreenshot",
              {format:"png",fromSurface:true,captureBeyondViewport:false})
            screenshotBytes=Buffer.from(frame.data,"base64")
          } finally { if (debugging.isAttached()) debugging.detach() }
        } finally { parent.setPosition(-1800,-1800) }
        assert.ok(screenshotBytes.length>100,"Native guest screenshot must not be empty")
        const screenshotPath=resolve(temp,"vendor-pill-native-guest.png")
        writeFileSync(screenshotPath,screenshotBytes)
        console.log("Native guest viewport screenshot:",screenshotPath)
        const actionsBefore=(await parent.webContents.executeJavaScript(
          "window.nativeTest.uiActions()")).length
        await siblingView.webContents.executeJavaScript(
          'document.querySelector(".hh-native-vendor-brand").click()')
        for(let retry=0;retry<40;retry++){
          if((await parent.webContents.executeJavaScript(
            "window.nativeTest.uiActions()")).length>actionsBefore)break
          await new Promise(done=>setTimeout(done,20))
        }
        assert.deepEqual(await parent.webContents.executeJavaScript(
          "window.nativeTest.uiActions()").then(actions=>actions.slice(actionsBefore)),[{
          slotId:sibling.slotId,extensionId:"codex-gateway",
          event:{id:"mode-switcher",instanceId:"instance-1",intent:{action:"toggle"}},
        }],"Clicking the real native brand button must reach the React island")
        assert.equal((await invoke(parent,"desktop:chat-surface-ui-state",{
          ...source,snapshots:[{...snapshot,props:{...snapshot.props,expanded:false}}]
        })).error,null)
        for(let retry=0;retry<40;retry++){
          if(await siblingView.webContents.executeJavaScript(
            'document.querySelector(".hh-native-vendor-brand")?.parentElement?.dataset.expanded==="false"'))break
          await new Promise(done=>setTimeout(done,20))
        }
        assert.equal(await siblingView.webContents.executeJavaScript(
          'getComputedStyle(document.querySelector(".hh-native-vendor-tabs")).display'),
          "none","Collapsed native pill must hide tab buttons")
        assert.equal((await invoke(parent,"desktop:chat-surface-ui-state",source)).error,null)
        for(let retry=0;retry<40;retry++){
          if(await siblingView.webContents.executeJavaScript(
            'document.querySelector(".hh-native-vendor-brand")?.parentElement?.dataset.expanded==="true"'))break
          await new Promise(done=>setTimeout(done,20))
        }
        await siblingView.webContents.executeJavaScript(
          'window.hhChatSurface.uiAction({id:"mode-switcher",instanceId:"instance-1",intent:{action:"select",value:"accounts"}})')
        for(let retry=0;retry<40;retry++){
          if((await parent.webContents.executeJavaScript("window.nativeTest.uiActions()")).length>actionsBefore+1)break
          await new Promise(done=>setTimeout(done,20))
        }
        assert.deepEqual(await parent.webContents.executeJavaScript(
          "window.nativeTest.uiActions()").then(actions=>actions[actionsBefore+1]),{
            slotId:sibling.slotId,extensionId:"codex-gateway",
            event:{id:"mode-switcher",instanceId:"instance-1",intent:{action:"select",value:"accounts"}},
          })
        assert.equal(siblingView.webContents.getOSProcessId(),siblingPids.at(-1),
          "Toggling native pill must not remount the Session's renderer process")
        await assert.rejects(siblingView.webContents.executeJavaScript(
          'window.hhChatSurface.uiAction({id:"mode-switcher",instanceId:"wrong",intent:{action:"toggle"}})'))
        await assert.rejects(siblingView.webContents.executeJavaScript(
          'window.hhChatSurface.uiAction({id:"mode-switcher",instanceId:"instance-1",intent:{action:"select",value:"wrong"}})'))
        assert.equal((await invoke(parent,"desktop:chat-surface-ui-state",{
          ...source,snapshots:[]
        })).error,null)
        await assert.rejects(siblingView.webContents.executeJavaScript(
          'window.hhChatSurface.uiAction({id:"mode-switcher",instanceId:"instance-1",intent:{action:"toggle"}})'),
          "Disposed UI lease cannot receive native actions")
        assert.equal(await siblingView.webContents.executeJavaScript(
          "document.body.dataset.chatUI"),"[]")
      } else {
        assert.equal(await siblingView.webContents.executeJavaScript(
          'document.querySelector(".hh-native-vendor-brand")'),null,
          "Ordinary sidebar must not render a vendor UI overlay")
      }
      assert.equal((await invoke(parent,"desktop:chat-surface-close",sibling.surfaceId)).error,null)
    }
    assert.equal(new Set(siblingPids).size,4,"Every normal/vendor/sidebar chat must be an independent OS renderer")
    assert.equal((await invoke(parent,"desktop:chat-surface-overview-reserve",descriptor.surfaceId,344)).error,null)
    for(let retry=0;retry<40;retry++){
      if(await child.executeJavaScript('document.body.dataset.reserve==="344"'))break
      await new Promise(done=>setTimeout(done,20))
    }
    assert.equal(await child.executeJavaScript("document.body.dataset.reserve"),"344")
    const snapshot={visible:true,html:'<section class="hh-overview-panel"><header>Tổng quan</header><button data-hh-overview-action="catalog">Tiện ích mở rộng</button></section>'}
    assert.ok((await invoke(attacker,"desktop:chat-surface-overview-present",snapshot)).error,
      "A foreign renderer cannot present Overview")
    assert.equal((await invoke(parent,"desktop:chat-surface-overview-present",snapshot)).error,null)
    for(let retry=0;retry<40;retry++){
      if(await child.executeJavaScript('document.body.dataset.mirrorVisible==="true"'))break
      await new Promise(done=>setTimeout(done,20))
    }
    assert.equal(await child.executeJavaScript("document.body.dataset.mirrorVisible"),"true")
    assert.ok((await child.executeJavaScript("document.body.dataset.mirrorContent")).includes("Tổng quan"))
    await child.executeJavaScript('window.hhChatSurface.overviewAction("catalog")')
    for(let retry=0;retry<40;retry++){
      if((await parent.webContents.executeJavaScript("window.nativeTest.overviewActions()")).length)break
      await new Promise(done=>setTimeout(done,20))
    }
    assert.deepEqual(await parent.webContents.executeJavaScript("window.nativeTest.overviewActions()"),["catalog"])
    assert.ok((await invoke(parent,"desktop:chat-surface-overview-present",{visible:false,html:""})).error===null)
    for(let retry=0;retry<40;retry++){
      if(await child.executeJavaScript('document.body.dataset.mirrorVisible==="false"'))break
      await new Promise(done=>setTimeout(done,20))
    }
    assert.equal(await child.executeJavaScript("document.body.dataset.mirrorVisible"),"false")
    await assert.rejects(child.executeJavaScript('window.hhChatSurface.overviewAction("catalog")'),
      "An offscreen original panel must reject stale mirrored actions")
    const scroll=await child.executeJavaScript(`({right:document.getElementById("scroller").getBoundingClientRect().right,
      inner:document.getElementById("inner").getBoundingClientRect().right,width:innerWidth})`)
    assert.ok(Math.abs(scroll.right-scroll.width)<2 && scroll.right-scroll.inner>330,
      "Guest's scrollbar must stay at its far right even when the reading column shrinks")
    const hidden=await invoke(parent,"desktop:chat-surface-geometry",descriptor.surfaceId,
      {x:18,y:44,width:910,height:556,visible:false})
    assert.equal(hidden.error,null)
    assert.equal(view.getVisible(),false)
    assert.equal(view.getBounds().width,910,
      "A hidden native guest must receive its final bounds before being revealed")
    const visible=await invoke(parent,"desktop:chat-surface-geometry",descriptor.surfaceId,
      {x:18,y:44,width:700,height:556,visible:true})
    assert.equal(visible.error,null)
    assert.equal(view.getBounds().width,700)
    assert.equal(view.getVisible(),true)
    const closing=invoke(parent,"desktop:chat-surface-close",descriptor.surfaceId)
    assert.equal(child.isDestroyed(),false,"View must survive until child release ACK")
    const closed=await closing
    assert.equal(closed.error,null,JSON.stringify(closed.error))
    assert.equal(owner.count(),0)
    assert.equal(child.isDestroyed(),true)
    // Exercise the real native promotion IPC and guest preload. Backend
    // receipts here are a controlled fixture, not a real provider Send.
    const draft = {surfaceId:"native-first-send",slotId:"draft-slot",
      conversationId:"",kind:"primary",draftRepositoryPath:temp}
    assert.ok((await invoke(parent,"desktop:chat-surface-open",
      {...draft,kind:"sidebar"})).error)
    assert.equal((await invoke(parent,"desktop:chat-surface-open",draft)).error,null)
    const draftView=parent.contentView.children.find(candidate=>candidate.webContents)
    const draftGuest=draftView.webContents
    assert.equal((await invoke(parent,"desktop:chat-surface-await-ready",draft.surfaceId)).error,null)
    const pid=draftGuest.getOSProcessId()
    await draftGuest.executeJavaScript('window.originalScroller=document.getElementById("scroller");window.originalScroller.scrollTop=40')
    await assert.rejects(draftGuest.executeJavaScript('window.hhChatSurface.promote("new-chat")'))
    const {ipcMain}=require("electron")
    ipcMain.handle("desktop:chat-request",(event,request)=>{
      owner.assertChatSender(event)
      const result={value:request.method==="create"?{id:"new-chat",repositoryPath:temp}:
        {accepted:true,sendId:request.input.id},error:null}
      owner.recordDraftRequest(event,request,result)
      return result
    })
    try {
      await draftGuest.executeJavaScript(`window.desktopNative.requestChat(${JSON.stringify({
        method:"create",repositoryPath:temp,select:false,intentId:"draft-intent"})})`)
      await assert.rejects(draftGuest.executeJavaScript('window.hhChatSurface.promote("new-chat")'))
      await draftGuest.executeJavaScript('window.desktopNative.requestChat({method:"send",input:{conversationId:"new-chat",id:"first"}})')
      await assert.rejects(draftGuest.executeJavaScript('window.hhChatSurface.promote("wrong-chat")'))
      await draftGuest.executeJavaScript('window.hhChatSurface.promote("new-chat")')
      assert.equal((await draftGuest.executeJavaScript("window.hhChatSurface.context()")).conversationId,"new-chat")
      assert.equal(draftGuest.getOSProcessId(),pid)
      assert.equal(parent.contentView.children.find(candidate=>candidate.webContents),draftView)
      assert.equal(await draftGuest.executeJavaScript('window.originalScroller===document.getElementById("scroller") && window.originalScroller.scrollTop===40'),true)
      assert.deepEqual(await parent.webContents.executeJavaScript("window.nativeTest.promotions()"),
        [{surfaceId:draft.surfaceId,conversationId:"new-chat"}])
      await assert.rejects(draftGuest.executeJavaScript('window.hhChatSurface.promote("new-chat")'))
    } finally { ipcMain.removeHandler("desktop:chat-request") }
    assert.equal((await invoke(parent,"desktop:chat-surface-close",draft.surfaceId)).error,null)
    assert.equal(owner.count(),0)
    owner.destroy()
    owner = registerChatSurfaceNativeOwner({
      protocol: { error, object, isChatUIProps, isChatUIAction },
      window:parent, url:()=>base+"/child.html",
      assertParentSender(event) {
        if (event.sender!==parent.webContents || event.senderFrame!==parent.webContents.mainFrame)
          throw new Error("Unexpected parent renderer")
      },
      resultError:(cause,operation)=>({value:null,error:{
        source:"desktop",operation,type:"dependency_error",message:String(cause?.message??cause),
        data:Array.isArray(cause?.data)?cause.data:[],causes:[],
      }}),
    })
    const late = {surfaceId:"native-delayed",slotId:"late-slot",
      conversationId:"delayed-child",kind:"primary"}
    assert.equal((await invoke(parent,"desktop:chat-surface-open",late)).error,null)
    const abandoned=parent.contentView.children.find(candidate=>candidate.webContents)
    assert.ok(abandoned,"Delayed native view must be allocated before readiness")
    const abandonedGuest=abandoned.webContents
    const pending=invoke(parent,"desktop:chat-surface-await-ready",late.surfaceId)
    await new Promise(done=>setTimeout(done,350))
    assert.equal(owner.count(),1,"A slow guest remains the sole conversation renderer")
    assert.equal(abandonedGuest.isDestroyed(),false,"No 45-second fallback revokes the live guest")
    const lateReady=await pending
    assert.equal(lateReady.error,null,"Late child readiness is authoritative")
    assert.equal(owner.count(),1)
    assert.equal((await invoke(parent,"desktop:chat-surface-close",late.surfaceId)).error,null)
    assert.equal(owner.count(),0)
    assert.equal(abandonedGuest.isDestroyed(),true)
    console.log("PASS Demo B WebContentsView: primary/sidebar/vendor/vendor-associated sidebar PIDs, bounds, pill authenticated state/action relays, reserve, release")
  } finally {
    owner?.destroy()
    attacker.destroy()
    parent.destroy()
    await new Promise(done=>server.close(done))
  }
}
void run().then(()=>app.quit(),cause=>{console.error(cause);app.exit(1)})
