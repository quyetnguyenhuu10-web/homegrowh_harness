/* Real isolated Electron WebView and WebContentsView using local URL surfaces. */
const assert=require("node:assert/strict")
const {spawnSync}=require("node:child_process")
const {createServer}=require("node:http")
const {mkdtempSync,writeFileSync,rmSync}=require("node:fs")
const {tmpdir}=require("node:os")
const {join,resolve}=require("node:path")
if(!process.versions.electron){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE
  const child=spawnSync(require("electron"),[__filename],{env,windowsHide:true,stdio:"inherit",timeout:45000})
  if(child.error)console.error(child.error)
  process.exit(child.status??1)
}
const {app,BrowserWindow}=require("electron")
const {buildSync}=require("esbuild")
app.disableHardwareAcceleration()
const temp=mkdtempSync(join(tmpdir(),"hh-extension-surface-"))
app.setPath("userData",join(temp,"profile"))
const listen=server=>new Promise(resolve=>server.listen(0,"127.0.0.1",()=>resolve("http://127.0.0.1:"+server.address().port)))
async function run(){
  const bundle=join(temp,"owner.cjs")
  buildSync({entryPoints:[resolve(__dirname,"../src/extension_surface.owner.ts")],bundle:true,platform:"node",format:"cjs",external:["electron"],outfile:bundle})
  const {createExtensionSurfaceOwner}=require(bundle)
  let trapHits=0
  const trap=createServer((_req,res)=>{trapHits++;res.end("bad")})
  const trapOrigin=await listen(trap)
  const childQuery="hh_chat_surface="+"a".repeat(64)+"&cap="+"b".repeat(64)
  let childHits=0,childApiHits=0,providerCrossHits=0
  const chat=createServer((req,res)=>{
    if(req.url==="/api"){childApiHits++;res.end("child data");return}
    if(req.url==="/cross"){providerCrossHits++;res.end("bad");return}
    childHits++
    res.setHeader("content-type","text/html")
    res.end('<body><div id="child">loading</div><script>fetch("/api").then(r=>r.text()).then(text=>document.querySelector("#child").textContent=text);fetch('+JSON.stringify(trapOrigin)+').catch(()=>{});</script></body>')
  })
  const childOrigin=await listen(chat)
  const childUrl=childOrigin+"/index.html?"+childQuery
  const server=createServer((req,res)=>{
    res.setHeader("content-type","text/html")
    res.end(req.url==="/parent"?"<html><body><div id=host>Host DOM</div><script>window.hostMarker=123</script></body></html>":
      `<html><body><div id=extension>Extension DOM</div><script>window.extensionMarker=456;fetch(${JSON.stringify(trapOrigin)}).catch(()=>{})</script></body></html>`)
  })
  const origin=await listen(server)
  const window=new BrowserWindow({show:false,width:800,height:600,webPreferences:{webviewTag:true,sandbox:true,contextIsolation:true,nodeIntegration:false}})
  const errors=[]
  const remoteClosed=[]
  let selectedKind="webcontentsview"
  const verified=[]
  const owner=createExtensionSurfaceOwner(window,{kindOf:()=>selectedKind,report:cause=>errors.push(cause),
    authorizeChatChild(id,pageId,url){return url===childUrl&&id==="codex-gateway"&&pageId.startsWith("provider-")},
    async verifyChatChild(id,pageId,url){if(url===childUrl&&id==="codex-gateway"&&pageId.startsWith("provider-")){verified.push(url);return true}return false},
    async closePage(id,pageId){remoteClosed.push({id,pageId})}})
  let webGuest
  window.webContents.on("will-attach-webview",(event,preferences,params)=>{
    if(owner.authorizeWebview(preferences,params)!=="allow")event.preventDefault()
  })
  window.webContents.on("did-attach-webview",(_event,guest)=>{assert.equal(owner.bindWebview(guest),true);webGuest=guest})
  try{
    await window.loadURL(origin+"/parent")
    assert.throws(()=>owner.allocate("ungranted"))
    await assert.rejects(owner.accept("fixture",{url:trapOrigin,pageId:"stale"},owner.epoch()-1))
    for(const kind of ["webcontentsview","webview"]){
      selectedKind=kind
      const receipt=await owner.accept("fixture",{url:origin+"/extension",pageId:kind},owner.epoch())
      const grant=owner.allocate(receipt.handle)
      assert.equal(grant.kind,kind)
      if(kind==="webview")await window.webContents.executeJavaScript(`(()=>{const view=document.createElement("webview");view.id="guest";view.style.cssText="width:320px;height:240px";view.setAttribute("partition",${JSON.stringify(grant.partition)});view.setAttribute("src",${JSON.stringify(grant.src)});document.body.append(view)})()`)
      await owner.awaitReady(receipt.handle)
      const view=kind==="webcontentsview"?window.contentView.children.find(v=>v.webContents&&v.webContents!==window.webContents):null
      const guest=kind==="webview"?webGuest:view?.webContents
      assert.ok(guest)
      assert.deepEqual(await guest.executeJavaScript("[document.getElementById('extension').textContent,typeof window.hostMarker,typeof require]"),["Extension DOM","undefined","undefined"])
      assert.deepEqual(await window.webContents.executeJavaScript("[document.getElementById('host').textContent,typeof window.extensionMarker]"),["Host DOM","undefined"])
      assert.throws(()=>owner.allocate(receipt.handle))
      assert.equal(owner.geometry(receipt.handle,{x:10,y:20,width:320,height:240,visible:true}),true)
      if(view)assert.deepEqual(view.getBounds(),{x:10,y:20,width:320,height:240})
      assert.equal(owner.geometry(receipt.handle,{x:10,y:20,width:320,height:240,visible:false}),true)
      await owner.close(receipt.handle)
      assert.ok(guest.isDestroyed())
      await owner.close(receipt.handle)
      if(kind==="webview")await window.webContents.executeJavaScript("document.getElementById('guest')?.remove()")
    }
    assert.equal(trapHits,0)
    assert.deepEqual(remoteClosed,[{id:"fixture",pageId:"stale"},{id:"fixture",pageId:"webcontentsview"},{id:"fixture",pageId:"webview"}])
    // Exercise the actual Electron frame/network policy, not a fake DOM.
    for(const kind of ["webcontentsview","webview"]){
      selectedKind=kind
      const receipt=await owner.accept("codex-gateway",{url:origin+"/extension",pageId:"provider-"+kind},owner.epoch())
      const grant=owner.allocate(receipt.handle)
      if(kind==="webview")await window.webContents.executeJavaScript(`(()=>{const view=document.createElement("webview");view.id="guest";view.style.cssText="width:320px;height:240px";view.setAttribute("partition",${JSON.stringify(grant.partition)});view.setAttribute("src",${JSON.stringify(grant.src)});document.body.append(view)})()`)
      await owner.awaitReady(receipt.handle)
      const guest=kind==="webview"?webGuest:window.contentView.children.find(v=>v.webContents&&v.webContents!==window.webContents)?.webContents
      assert.ok(guest)
      await guest.executeJavaScript(`(()=>{const frame=document.createElement("iframe");frame.src=${JSON.stringify(childUrl)};document.body.append(frame)})()`)
      const deadline=Date.now()+8000
      let rendered=false
      while(Date.now()<deadline&&!rendered){
        const frame=guest.mainFrame.frames.find(f=>f.url===childUrl)
        if(frame)rendered=await frame.executeJavaScript('document.querySelector("#child")?.textContent==="child data"').catch(()=>false)
        if(!rendered)await new Promise(done=>setTimeout(done,40))
      }
      assert.equal(rendered,true,"Provider iframe did not load authorized child and its same-origin API")
      assert.equal(await guest.executeJavaScript(`fetch(${JSON.stringify(childOrigin+"/cross")}).then(()=>true,()=>false)`),false)
      assert.equal(await guest.executeJavaScript(`fetch(${JSON.stringify(childUrl)}).then(()=>true,()=>false)`),false)
      // Same-shaped but unallocated URLs must never reach the child server.
      const invalid=childUrl.replace("b".repeat(64),"c".repeat(64))
      await guest.executeJavaScript(`new Promise(done=>{const f=document.createElement("iframe");f.onload=()=>done(true);f.onerror=()=>done(false);f.src=${JSON.stringify(invalid)};document.body.append(f);setTimeout(()=>done(false),400)})`)
      assert.equal(providerCrossHits,0)
      assert.equal(await guest.executeJavaScript("typeof require"),"undefined")
      await owner.close(receipt.handle)
      if(kind==="webview")await window.webContents.executeJavaScript("document.getElementById('guest')?.remove()")
    }
    assert.equal(childHits,2)
    assert.equal(childApiHits,2)
    assert.ok(verified.filter(url=>url===childUrl).length>=2)
    assert.equal(trapHits,0)
    assert.deepEqual(errors,[])
    await owner.clear()
    console.log("Both extension surface modes passed: real isolated DOM, origin fence, bounds, local guest close")
  }finally{await owner.clear().catch(()=>{});window.destroy();server.close();trap.close();chat.close()}
}
app.whenReady().then(run).then(()=>{app.exit(0)},error=>{console.error(error);app.exit(1)})
process.on("exit",()=>{try{rmSync(temp,{recursive:true,force:true})}catch{}})
