/* Actual Browser application and production Desktop guest/renderer owners.
 * Website responses use an isolated Electron HTTPS protocol fixture. */
const assert=require("node:assert/strict")
const {spawn,spawnSync}=require("node:child_process")
const {once}=require("node:events")
const {createInterface}=require("node:readline")
const {createServer}=require("node:http")
const {mkdtempSync,rmSync,readFileSync,writeFileSync}=require("node:fs")
const {tmpdir}=require("node:os")
const {join,resolve}=require("node:path")
if(!process.versions.electron){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE
  const result=spawnSync(require("electron"),[__filename],{env,windowsHide:true,stdio:"inherit",timeout:60000})
  if(result.error)console.error(result.error);process.exit(result.status??1)
}
const {app,BrowserWindow,session,ipcMain}=require("electron")
const {buildSync}=require("esbuild")
const root=resolve(__dirname,"../../.."),src=resolve(__dirname,"../src")
const temp=mkdtempSync(join(tmpdir(),"hh-browser-real-"))
app.setPath("userData",join(temp,"electron"));app.disableHardwareAcceleration()
const sleep=ms=>new Promise(done=>setTimeout(done,ms))
const wait=async(check,label)=>{const deadline=Date.now()+10000;while(Date.now()<deadline){if(await check())return;await sleep(30)}throw Error(label)}
async function run(){
  const main=join(temp,"owner.cjs"),preload=join(temp,"preload.cjs")
  buildSync({stdin:{contents:'export {createExtensionSurfaceOwner} from "./extension_surface.owner.ts"',resolveDir:src,loader:"ts"},bundle:true,platform:"node",format:"cjs",external:["electron"],outfile:main})
  writeFileSync(preload,'const {contextBridge,ipcRenderer}=require("electron");contextBridge.exposeInMainWorld("fixture",{invoke:(...args)=>ipcRenderer.invoke("browser:fixture",...args),subscribe:listener=>ipcRenderer.on("browser:state",(_e,state)=>listener(state))})')
  const {createExtensionSurfaceOwner}=require(main)
  const browser=session.fromPartition("persist:hh-browser")
  const websiteHits=[]
  browser.protocol.handle("https",request=>{
    const url=new URL(request.url)
    websiteHits.push(url.href)
    return new Response('<!doctype html><title>'+url.pathname+'</title><body><p id="site">Website '+url.pathname+'</p><a id="next" href="https://example.com/next">Next</a></body>',{headers:{"content-type":"text/html"}})
  })
  const server=createServer((_req,res)=>{res.setHeader("content-type","text/html");res.end('<html><body style="margin:0"><main id="hh-extension-content" style="position:relative;width:480px;height:600px"><section id="hh-extension-view" class="host-contributed-view" style="position:absolute;inset:0"></section></main></body></html>')})
  await new Promise(done=>server.listen(0,"127.0.0.1",done))
  const parent="http://127.0.0.1:"+server.address().port
  const proc=spawn(process.execPath,[join(root,"plugins/browser/direct-entry.mjs")],{cwd:temp,env:{...process.env,ELECTRON_RUN_AS_NODE:"1",HH_BROWSER_PROFILE_DIR:join(temp,"history")},stdio:["pipe","pipe","pipe"],windowsHide:true})
  let stderr="",window,owner,guest;proc.stderr.on("data",v=>stderr+=v)
  const exited=once(proc,"exit"),lines=createInterface({input:proc.stdout}),errors=[],requests=[]
  try{
    const [line]=await Promise.race([once(lines,"line"),exited.then(()=>{throw Error(stderr)}),sleep(10000).then(()=>{throw Error("Browser readiness deadline")})])
    const {origin}=JSON.parse(line)
    const post=async(path,input)=>{const response=await fetch(origin+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)});const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value}
    window=new BrowserWindow({show:false,width:800,height:650,webPreferences:{preload,contextIsolation:true,sandbox:true,webviewTag:true,backgroundThrottling:false}})
    const navigate=async(pageId,query)=>{requests.push(query);return (await post("/navigate",{pageId,query})).url}
    owner=createExtensionSurfaceOwner(window,{kindOf:()=>"webview",browserNavigate:navigate,closePage:(_id,pageId)=>post("/close",{pageId}),publishBrowser:state=>window.webContents.send("browser:state",state),report:cause=>errors.push(String(cause))})
    window.webContents.on("will-attach-webview",(event,prefs,params)=>{if(owner.authorizeWebview(prefs,params)!=="allow")event.preventDefault()})
    window.webContents.on("did-attach-webview",(_event,value)=>{assert.ok(owner.bindWebview(value));guest=value})
    ipcMain.handle("browser:fixture",async(event,method,...args)=>{
      assert.equal(event.sender,window.webContents)
      if(method==="allocate")return owner.allocate(...args)
      if(method==="ready")return owner.awaitReady(...args)
      if(method==="geometry")return owner.geometry(...args)
      if(method==="close")return owner.close(...args)
      if(method==="recent")return (await fetch(origin+"/recent-searches")).json()
      if(method==="browser"){
        const [handle,action,query]=args
        return owner.browserAction(handle,action,action==="navigate"?await navigate(owner.pageId(handle,"browser"),query):undefined)
      }
      throw Error("Unexpected fixture call")
    })
    await window.loadURL(parent)
    await window.webContents.insertCSS(readFileSync(join(src,"../../renderer/src/extension_workspace.css"),"utf8"))
    const js=code=>window.webContents.executeJavaScript(code)
    await js(buildSync({stdin:{contents:'import {createExtensionSurfaceRenderer} from "../../renderer/src/extension_surface_renderer.owner.ts";const invoke=(...args)=>window.fixture.invoke(...args);window.errors=[];window.views=createExtensionSurfaceRenderer({allocate:k=>invoke("allocate",k),ready:k=>invoke("ready",k),geometry:(...a)=>invoke("geometry",...a),close:k=>invoke("close",k),browser:(...a)=>invoke("browser",...a),browserRecent:()=>invoke("recent")},e=>window.errors.push(String(e)));window.fixture.subscribe(state=>window.views.browserState(state));',resolveDir:src,loader:"ts"},bundle:true,platform:"browser",format:"iife",write:false}).outputFiles[0].text)
    const doc=await owner.accept("browser",await post("/open",{}),owner.epoch())
    await js('window.views.mount("browser",'+JSON.stringify(doc)+',document.querySelector("#hh-extension-view"),{tabKey:1,lifecycle:"retain",context:""})')
    await wait(()=>guest&&guest.executeJavaScript('!!document.querySelector(".hh-browser-start-input")'),"Browser start UI missing")
    await guest.executeJavaScript('(()=>{const i=document.querySelector(".hh-browser-start-input");i.value="https://example.com/first";i.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))})()')
    const site=()=>window.contentView.children.find(v=>v.webContents?.session===browser)
    await wait(()=>site()?.webContents.getURL()==="https://example.com/first"&&site().getVisible(),"First website not visible: "+errors.join("; "))
    assert.equal(await site().webContents.executeJavaScript('document.querySelector("#site").textContent'),"Website /first")
    await wait(()=>js('!!document.querySelector(".hh-browser-address")'),"Original Browser address bar absent")
    await js('(()=>{const i=document.querySelector(".hh-browser-address");i.value="https://example.com/second";i.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))})()')
    await wait(()=>site().webContents.getURL()==="https://example.com/second"&&site().getVisible(),"Second website not visible")
    await js('document.querySelector("[aria-label=\'Quay lại\']").click()')
    await wait(()=>site().webContents.getURL()==="https://example.com/first","Back failed")
    await js('document.querySelector("[aria-label=\'Tiến tới\']").click()')
    await wait(()=>site().webContents.getURL()==="https://example.com/second","Forward failed")
    const hits=websiteHits.length
    await js('document.querySelector("[aria-label=\'Tải lại\']").click()')
    await wait(()=>websiteHits.length>hits,"Reload failed")
    await wait(()=>site().getVisible(),"Website did not reappear after reload")
    await js('window.views.park()');await wait(()=>!site().getVisible(),"Park did not hide website")
    const identity=site().webContents.id
    await js('(()=>{const placeholder=document.createElement("section");document.querySelector("#hh-extension-content").append(placeholder);window.views.restore("browser",placeholder,1)})()')
    await wait(()=>site().getVisible(),"Restore failed");assert.equal(site().webContents.id,identity)
    assert.deepEqual(requests,["https://example.com/first","https://example.com/second"])
    assert.deepEqual(errors,[]);assert.deepEqual(await js("window.errors"),[])
    await owner.close(doc.handle)
    assert.equal(site(),undefined)
    const initial=await owner.accept("browser",await post("/open",{query:"fixture keyword"}),owner.epoch())
    await js('(()=>{window.views.disposeRetained("browser",1);const slot=document.createElement("section");slot.id="hh-extension-view";slot.style.cssText="position:absolute;inset:0";document.querySelector("#hh-extension-content").append(slot);return window.views.mount("browser",'+JSON.stringify(initial)+',slot,{tabKey:2,lifecycle:"retain",context:""})})()')
    await wait(()=>site()?.webContents.getURL()==="https://www.google.com/search?q=fixture%20keyword"&&site().getVisible(),"Initial tab query did not navigate")
    assert.deepEqual(requests,["https://example.com/first","https://example.com/second","fixture keyword"])
    assert.deepEqual(await(await fetch(origin+"/recent-searches")).json(),["fixture keyword"])
    await owner.close(initial.handle)
    console.log("PASS real Browser app: initial Enter, HTTP navigate, visible site, address, back, forward, reload, retained view, exact close")
  }finally{
    await owner?.clear().catch(()=>{});window?.destroy();ipcMain.removeHandler("browser:fixture")
    proc.stdin.end();await Promise.race([exited,sleep(5000).then(()=>proc.kill())]);lines.close()
    server.closeAllConnections();server.close();browser.protocol.unhandle("https")
  }
}
app.whenReady().then(run).then(()=>app.exit(0),cause=>{console.error(cause);app.exit(1)})
process.on("exit",()=>{try{rmSync(temp,{recursive:true,force:true})}catch{}})
