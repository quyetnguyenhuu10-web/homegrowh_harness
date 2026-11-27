/* Actual built vendor applications + production Desktop surface and child
 * owners. Isolated fixture catalog/child documents; no live profile or app. */
const assert=require("node:assert/strict")
const {spawn,spawnSync}=require("node:child_process")
const {once}=require("node:events")
const {createInterface}=require("node:readline")
const {createServer}=require("node:http")
const {randomBytes}=require("node:crypto")
const {mkdtempSync,mkdirSync,rmSync,readFileSync}=require("node:fs")
const {tmpdir}=require("node:os")
const {join,resolve}=require("node:path")
if(!process.versions.electron){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE
  const result=spawnSync(require("electron"),[__filename],{env,windowsHide:true,stdio:"inherit",timeout:90000})
  if(result.error)console.error(result.error);process.exit(result.status??1)
}
const {app,BrowserWindow}=require("electron"),{buildSync}=require("esbuild")
const root=resolve(__dirname,"../../.."),desktop=resolve(__dirname,".."),temp=mkdtempSync(join(tmpdir(),"hh-desktop-vendor-real-"))
app.setPath("userData",join(temp,"electron"));app.disableHardwareAcceleration();app.on("window-all-closed",()=>{})
const sleep=ms=>new Promise(done=>setTimeout(done,ms))
const wait=async(check,label)=>{const deadline=Date.now()+12000;while(Date.now()<deadline){if(await check())return;await sleep(40)}throw Error(label)}
const listen=server=>new Promise(done=>server.listen(0,"127.0.0.1",()=>done("http://127.0.0.1:"+server.address().port)))
async function run(){
  const bundle=join(temp,"owner.cjs")
  buildSync({stdin:{contents:'export {createExtensionSurfaceOwner} from "./extension_surface.owner.ts";export {createVendorChildSurfaceOwner} from "./vendor_child_surface.owner.ts";export {parseExtensionEmbedding} from "./extension_embedding.contract.ts"',resolveDir:join(desktop,"src"),loader:"ts"},bundle:true,platform:"node",format:"cjs",external:["electron"],outfile:bundle})
  const {createExtensionSurfaceOwner,createVendorChildSurfaceOwner,parseExtensionEmbedding}=require(bundle)
  const policy=parseExtensionEmbedding(readFileSync(join(desktop,"configs/extensions.toml"),"utf8"))
  const host=createServer((_req,res)=>{res.setHeader("content-type","text/html");res.end("<html><body></body></html>")})
  const parentOrigin=await listen(host)
  try{
    for(const [id,dir] of [["codex-gateway","codex_gateway"],["antigravity","antigravity"]]){
      const profile=join(temp,dir);mkdirSync(profile)
      const children=new Map(),spawned=[],closed=[],grantToken=randomBytes(32).toString("hex")
      let unblockSecond
      const secondGate=new Promise(done=>{unblockSecond=done})
      const frontend=createServer(async(req,res)=>{
        const pageId=req.headers["x-hh-extension-page"]
        if(req.headers.authorization!=="Bearer "+grantToken||typeof pageId!=="string"||!pageId){res.writeHead(403);res.end();return}
        if(req.method==="POST"&&req.url==="/v1/surfaces"){
          const chunks=[];for await(const chunk of req)chunks.push(chunk)
          const {conversationId}=JSON.parse(Buffer.concat(chunks).toString())
          if(conversationId==="second")await secondGate
          const surfaceId=randomBytes(32).toString("hex"),cap=randomBytes(32).toString("hex")
          const query="/index.html?hh_chat_surface="+surfaceId+"&cap="+cap
          const server=createServer((request,response)=>{
            if(request.url!==query){response.writeHead(404);response.end();return}
            response.setHeader("content-type","text/html");response.end("<title>Child fixture</title><p>Child "+conversationId+"</p>")
          })
          const childOrigin=await listen(server),url=childOrigin+query,pid=100+spawned.length
          children.set(conversationId,{server,url,surfaceId,pid,conversationId,owner:id,pageId});spawned.push(conversationId)
          res.writeHead(201,{"content-type":"application/json"});res.end(JSON.stringify({surfaceId,url,pid}));return
        }
        if(req.method==="DELETE"){
          const child=[...children.values()].find(value=>req.url==="/v1/surfaces/"+value.surfaceId&&value.pageId===pageId)
          if(child){closed.push(child.conversationId);child.server.closeAllConnections();await new Promise(done=>child.server.close(done));children.delete(child.conversationId);res.writeHead(204);res.end();return}
        }
        res.writeHead(404);res.end()
      })
      const frontendOrigin=await listen(frontend)
      const env={...process.env,ELECTRON_RUN_AS_NODE:"1",HOME:profile,USERPROFILE:profile,APPDATA:profile,LOCALAPPDATA:profile,CODEX_GATEWAY_DATA_DIR:join(profile,"codex"),ANTIGRAVITY_GATEWAY_DATA_DIR:join(profile,"antigravity")}
      for(const k of Object.keys(env))if(k.startsWith("HH_VENDOR_CHAT_")||k.startsWith("HH_VENDOR_FRONTEND_"))delete env[k]
      env.HH_VENDOR_FRONTEND_ORIGIN=frontendOrigin;env.HH_VENDOR_FRONTEND_GRANT=grantToken
      const proc=spawn(process.execPath,[join(root,"plugins",dir,"direct-entry.mjs")],{cwd:temp,env,stdio:["pipe","pipe","pipe"],windowsHide:true})
      const exited=once(proc,"exit"),lines=createInterface({input:proc.stdout})
      let stderr="",window,outer,guest;proc.stderr.on("data",v=>stderr+=v)
      const errors=[],intents=[],repo="D:/vendor-fixture"
      const row=(name,title)=>({id:name,title,repositoryPath:repo,chat_vendor:{extension_id:id}})
      const rows=[row("first","First Chat"),row("second","Second Chat")]
      try{
        const [line]=await Promise.race([once(lines,"line"),exited.then(()=>{throw Error("Vendor exited: "+stderr)}),sleep(10000).then(()=>{throw Error("Vendor readiness deadline")})])
        const {origin}=JSON.parse(line)
        const post=async(path,input)=>{
          const response=await fetch(origin+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input),redirect:"error"})
          const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));return result
        }
        const remote=await post("/open",{}),page={id,pageId:remote.pageId}
        const ok=value=>({value,error:null})
        const vendor=createVendorChildSurfaceOwner({
          async describe(surfaceId){return [...children.values()].find(value=>value.surfaceId===surfaceId)},
          async request(_id,endpoint,input){return ok(await post(({embed_chat:"/chat/embed",detach_chat:"/chat/detach",chat_projection:"/chat/projection"})[endpoint],input))},
          async conversation(_id,action,input){
            if(action==="authorize")return ok(rows.find(r=>r.id===input.conversationId))
            if(action==="repositories")return ok([{path:repo,name:"vendor-fixture"}])
            if(action==="create"){rows.push(row("created","Created Chat"));return ok({conversationId:"created"})}
            return ok(rows)
          },
        })
        window=new BrowserWindow({show:false,width:900,height:650,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:true}})
        outer=createExtensionSurfaceOwner(window,{
          kindOf:policy.kindOf,report:cause=>errors.push(String(cause)),
          authorizeChatChild:(id,pageId,url)=>vendor.allows({id,pageId},url),
          verifyChatChild:(id,pageId,url)=>vendor.verify({id,pageId},url),
          async closePage(id,pageId){await vendor.close({id,pageId});await post("/close",{pageId})},
          async vendorIntent(id,pageId,intent){
            assert.equal(id,page.id);assert.equal(pageId,page.pageId);intents.push(intent.action)
            if(intent.action==="close")await vendor.detach(page,intent.conversationId)
            else if(intent.action==="create"){const value=await vendor.create(page,intent.repositoryPath);await vendor.select(page,value.id)}
            else await vendor.select(page,intent.conversationId)
          },
        })
        window.webContents.on("will-attach-webview",(event,prefs,params)=>{if(outer.authorizeWebview(prefs,params)!=="allow")event.preventDefault()})
        window.webContents.on("did-attach-webview",(_event,value)=>{assert.equal(outer.bindWebview(value),true);guest=value})
        await window.loadURL(parentOrigin)
        const surface=await outer.accept(id,remote,outer.epoch())
        await vendor.project(page)
        const grant=outer.allocate(surface.handle);assert.equal(grant.kind,"webview")
        await window.webContents.executeJavaScript(`(()=>{const view=document.createElement("webview");view.style.cssText="width:900px;height:650px";view.partition=${JSON.stringify(grant.partition)};view.src=${JSON.stringify(grant.src)};document.body.append(view)})()`)
        await outer.awaitReady(surface.handle);assert.ok(guest)
        const js=code=>guest.executeJavaScript(code)
        await vendor.select(page,"first")
        await wait(()=>js('!!document.querySelector(".hh-vendor-pill")&&!!document.querySelector(".hh-vendor-chat-surface:not([hidden]) iframe:not([hidden])")'),"Actual vendor pill/first Chat absent")
        await wait(()=>guest.mainFrame.frames.some(f=>f.url===children.get("first").url),"First allocated child did not load")
        await js('(()=>{const b=document.querySelector(".hh-vendor-pill__brand");if(b.getAttribute("aria-expanded")!=="true")b.click()})()')
        await wait(()=>js('!!document.querySelector(\'[data-tab-value="navigation"]\')'),"Original navigation missing")
        const accountMs=await js(`(()=>{const t=performance.now();document.querySelector('[data-tab-value="accounts"]').dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));if(document.querySelector('.${id==="codex-gateway"?"cw":"ag"}-account-tab').hidden)throw Error("Account click did not change UI synchronously");return performance.now()-t})()`)
        const firstUrl=children.get("first").url
        const retainedMs=await js(`(()=>{const t=performance.now();document.querySelector('[data-tab-value="chat:first"]').click();if(document.querySelector(".hh-vendor-chat-surface").hidden||document.querySelector(".hh-vendor-chat-surface iframe:not([hidden])")?.src!==${JSON.stringify(firstUrl)})throw Error("Retained chat did not show synchronously");return performance.now()-t})()`)
        await js('document.querySelector(\'[data-tab-value="navigation"]\').click()')
        await wait(()=>js('!!document.querySelector(\'[data-conversation-id="second"]\')'),"Catalog did not reach real app")
        await js('document.querySelector(\'[data-conversation-id="second"]\').click()')
        assert.equal(await js('!document.querySelector(".hh-vendor-chat-loading").hidden'),true,"New chat did not show pending UI before backend allocation")
        assert.equal(children.has("second"),false)
        await js('document.querySelector(\'[data-tab-value="accounts"]\').dispatchEvent(new MouseEvent("click",{bubbles:true,detail:1}))')
        assert.equal(await js(`!document.querySelector('.${id==="codex-gateway"?"cw":"ag"}-account-tab').hidden`),true)
        unblockSecond()
        await wait(()=>intents.includes("open")&&children.has("second"),"Real navigation click did not reach Desktop owner: "+errors.join(";"))
        await wait(()=>js('document.querySelectorAll(".hh-vendor-chat-surface iframe").length===2'),"Second retained tab absent")
        await wait(()=>guest.mainFrame.frames.some(f=>f.url===children.get("second").url),"Second child did not load")
        assert.equal(await js(`!document.querySelector('.${id==="codex-gateway"?"cw":"ag"}-account-tab').hidden`),true,"Late Chat allocation stole local account focus")
        await vendor.select(page,"first")
        assert.deepEqual(spawned,["first","second"]);assert.deepEqual(closed,[])
        assert.ok(guest.mainFrame.frames.some(f=>f.url===firstUrl))
        rows[0].title="Refreshed title";await vendor.project(page)
        await vendor.detach(page,"second")
        await wait(()=>js('document.querySelectorAll(".hh-vendor-chat-surface iframe").length===1'),"Exact detach did not remove frame")
        assert.deepEqual(closed,["second"]);assert.equal(vendor.allows(page,firstUrl),true)
        await outer.close(surface.handle);assert.deepEqual(closed,["second","first"]);assert.ok(guest.isDestroyed());assert.deepEqual(errors,[])
        window.destroy();window=undefined
        proc.stdin.end();const [code]=await Promise.race([exited,sleep(10000).then(()=>{throw Error("Vendor EOF deadline")})]);assert.equal(code,0,stderr)
        console.log(id+": account handler "+accountMs.toFixed(1)+"ms, retained chat "+retainedMs.toFixed(1)+"ms; held allocation feedback, late ACK focus and lifecycle PASS")
      }finally{
        unblockSecond()
        await outer?.clear().catch(()=>{});window?.destroy();lines.close()
        for(const {server} of children.values()){server.closeAllConnections();server.close()}
        frontend.closeAllConnections();frontend.close()
        if(proc.exitCode===null&&proc.signalCode===null)proc.kill();await exited.catch(()=>{})
      }
    }
  }finally{host.closeAllConnections();host.close()}
}
app.whenReady().then(run).then(()=>app.exit(0),cause=>{console.error(cause);app.exit(1)})
process.on("exit",()=>{try{rmSync(temp,{recursive:true,force:true})}catch{}})
