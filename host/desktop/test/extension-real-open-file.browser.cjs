/* Production preload, production Rust manager and actual Open File app.
 * The isolated test repository/profile never use the user's running app. */
const assert=require("node:assert/strict")
const {spawn,spawnSync}=require("node:child_process")
const {createServer}=require("node:http")
const {createInterface}=require("node:readline")
const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,copyFileSync,cpSync,rmSync}=require("node:fs")
const {tmpdir}=require("node:os")
const {join,resolve}=require("node:path")
const {randomBytes}=require("node:crypto")
if(!process.versions.electron){
  const env={...process.env,HH_TEST_NODE:process.execPath};delete env.ELECTRON_RUN_AS_NODE
  const child=spawnSync(require("electron"),[__filename],{env,windowsHide:true,stdio:"inherit",timeout:90000})
  if(child.error)console.error(child.error)
  process.exit(child.status??1)
}
const {app,BrowserWindow,ipcMain}=require("electron")
const {buildSync}=require("esbuild")
const temp=mkdtempSync(join(tmpdir(),"hh-real-open-file-"))
app.setPath("userData",join(temp,"electron"));app.disableHardwareAcceleration()
app.on("window-all-closed",()=>{})
const desktop=resolve(__dirname,".."),root=resolve(desktop,"../.."),src=join(desktop,"src")
const pass=value=>({value,error:null})
const until=async(predicate,message)=>{const deadline=Date.now()+15000;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,30))}throw Error(message)}
async function run(){
  const testRoot=join(temp,"runtime"),packageRoot=join(testRoot,"plugins","open-file"),repo=join(temp,"repo"),profile=join(temp,"profile")
  mkdirSync(packageRoot,{recursive:true});mkdirSync(repo);mkdirSync(profile)
  const original=join(root,"plugins","open-file")
  for(const name of ["extension.toml","direct-entry.mjs","package.json","icon.svg"])copyFileSync(join(original,name),join(packageRoot,name))
  cpSync(join(original,"dist"),join(packageRoot,"dist"),{recursive:true})
  writeFileSync(join(repo,"proof.txt"),"HH_REAL_OPEN_FILE_CONTENT_2026")
  const config=join(temp,"runtime.toml");writeFileSync(config,"version = 2\n")
  const token=randomBytes(32).toString("hex"),agent=randomBytes(32).toString("hex")
  const manager=spawn(process.env.HH_TEST_MANAGER??join(root,"host/runtime/target/debug/hh-host-runtime.exe"),
    ["--extension-manager","--root",testRoot,"--node",process.env.HH_TEST_NODE,"--runtime-config",config,"--profile",profile],
    {cwd:testRoot,env:{...process.env,HH_HOST_RUNTIME_TOKEN:token,HH_CHAT_EXTENSION_HOST_TOKEN:agent},windowsHide:true,stdio:["pipe","pipe","pipe"]})
  let stderr=""
  manager.stderr.on("data",chunk=>{stderr=(stderr+String(chunk)).slice(-8000)})
  let server,window,client,owner
  try{
    const entry=await new Promise((done,reject)=>{
      const timer=setTimeout(()=>reject(Error("Manager readiness timed out: "+stderr)),20000)
      manager.once("error",cause=>{clearTimeout(timer);reject(cause)})
      manager.once("exit",code=>{clearTimeout(timer);reject(Error("Manager exited: "+code+" "+stderr))})
      createInterface({input:manager.stdout}).once("line",line=>{clearTimeout(timer);try{done(JSON.parse(line))}catch(cause){reject(cause)}})
    })
    assert.equal(entry.type,"extension_manager_ready")
    const main=join(temp,"main.cjs"),preload=join(temp,"preload.cjs")
    buildSync({stdin:{contents:'export {createExtensionSurfaceOwner} from "./extension_surface.owner.ts";export {createRemoteHostRuntime} from "./host_runtime_client.public.ts";export {parseExtensionEmbedding} from "./extension_embedding.contract.ts"',resolveDir:src,loader:"ts"},bundle:true,platform:"node",format:"cjs",external:["electron"],outfile:main})
    const {createExtensionSurfaceOwner,createRemoteHostRuntime,parseExtensionEmbedding}=require(main)
    const policy=parseExtensionEmbedding(readFileSync(join(desktop,"configs/extensions.toml"),"utf8"))
    assert.equal(policy.kindOf("open-file"),"webview")
    buildSync({entryPoints:[join(src,"desktop_preload.public.ts")],bundle:true,platform:"node",format:"cjs",external:["electron"],loader:{".css":"text",".svg":"dataurl"},outfile:preload})
    client=createRemoteHostRuntime(entry.url,token,entry.url)
    const entries=await client.listExtensions();assert.equal(entries.error,null)
    assert.deepEqual(entries.value.map(e=>e.id),["open-file"])
    const catalog=await client.catalogExtensions();assert.equal(catalog.error,null)
    assert.equal(catalog.value[0].title,"Open File")
    assert.equal(catalog.value[0].installed,true)
    server=createServer((_req,res)=>{res.setHeader("content-type","text/html");res.end('<html><body style="margin:0;background:#101010;color:white"><div class="desktop-titlebar"></div><div id="root"></div></body></html>')})
    await new Promise(done=>server.listen(0,"127.0.0.1",done))
    const origin="http://127.0.0.1:"+server.address().port
    window=new BrowserWindow({show:false,width:1000,height:700,webPreferences:{preload,webviewTag:true,contextIsolation:true,sandbox:true,nodeIntegration:false}})
    const errors=[],opened=[],closed=[]
    owner=createExtensionSurfaceOwner(window,{kindOf:policy.kindOf,report:cause=>errors.push(String(cause)),
      async closePage(id,pageId){const receipt=await client.closeExtension({id,pageId});if(receipt.error)throw receipt.error;closed.push(pageId)}})
    let guest
    window.webContents.on("will-attach-webview",(event,preferences,params)=>{if(owner.authorizeWebview(preferences,params)!=="allow")event.preventDefault()})
    window.webContents.on("did-attach-webview",(_event,value)=>{assert.equal(owner.bindWebview(value),true);guest=value})
    const handle=(channel,fn)=>ipcMain.handle(channel,async(event,...args)=>{assert.equal(event.sender,window.webContents);return fn(...args)})
    handle("desktop:extensions-list",()=>client.listExtensions())
    handle("desktop:extensions-catalog",()=>client.catalogExtensions())
    handle("desktop:extensions-open",async input=>{const result=await client.openExtension(input);if(result.error)return result;opened.push(input);return pass(await owner.accept(input.id,result.value,owner.epoch()))})
    handle("desktop:extensions-repository",async input=>{const ids=owner.pageIds(input.id);for(const pageId of ids.length?ids:[undefined]){const receipt=await client.requestExtension({id:input.id,endpoint:"repository_update",input:{conversationId:input.conversationId,repositoryPath:input.repositoryPath,...(pageId?{pageId}:{})}});if(receipt.error)return receipt}return pass(true)})
    handle("desktop:extension-surface",async request=>{
      if(request.method==="allocate")return pass(owner.allocate(request.handle))
      if(request.method==="ready")return pass(await owner.awaitReady(request.handle))
      if(request.method==="geometry")return pass(owner.geometry(request.handle,request.bounds))
      if(request.method==="close"){await owner.close(request.handle);return pass(true)}
      throw Error("Unknown surface operation")
    })
    handle("desktop:workspace-entry",()=>pass({pluginId:"chat-workspace",url:origin+"/fake",independentFrontend:true}))
    handle("desktop:application-layout",()=>pass(true))
    handle("desktop:workspace-frontend-navigation",()=>pass({revision:0,visible:true}))
    handle("desktop:host-search-history",()=>pass([]))
    handle("desktop:app-update",()=>pass({phase:"idle",version:"0.2.0",progress:0}))
    handle("desktop:chat-surface-overlay-escape",()=>pass(true))
    handle("desktop:chat-surface-overview-present",()=>pass(true))
    const evaluate=code=>window.webContents.executeJavaScript(code)
    await window.loadURL(origin+"/parent")
    await until(()=>evaluate('!!document.querySelector("#hh-host-workspace-frame")&&!!document.querySelector("[data-extension-id=open-file]")'),"Shell/catalog not ready")
    const selection=new Promise((done,reject)=>{
      const timer=setTimeout(()=>reject(Error("Desktop draft selection not acknowledged")),5000)
      const listener=(_event,id,result)=>{if(id!=="real-file-draft")return;clearTimeout(timer);ipcMain.removeListener("desktop:workspace-frontend-vendor-result",listener);result.error?reject(result.error):done()}
      ipcMain.on("desktop:workspace-frontend-vendor-result",listener)
      window.webContents.send("desktop:workspace-frontend-vendor",{requestId:"real-file-draft",action:"draft",repositoryPath:repo})
    })
    await selection
    await evaluate('document.getElementById("hh-host-right-toggle").click()')
    await until(()=>evaluate('document.getElementById("hh-host-panel").dataset.shellOpen==="true"'),"Right panel not opened")
    await evaluate('document.querySelector(".hh-extension-home-entry[data-extension-id=open-file]").click()')
    await until(()=>guest&&!guest.isDestroyed(),"Real WebView did not attach")
    await until(()=>guest.executeJavaScript('!!document.querySelector(".of-tree .of-row")'),"Actual Open File repository tree did not load")
    assert.equal(opened[0].repositoryPath,repo)
    assert.equal(await evaluate('document.querySelectorAll("#hh-extension-view webview").length'),1)
    assert.equal(await guest.executeJavaScript('document.querySelector(".of-entry-name").textContent'),"proof.txt")
    await guest.executeJavaScript('document.querySelector(".of-row").click()')
    await until(()=>guest.executeJavaScript('document.body.innerText.includes("HH_REAL_OPEN_FILE_CONTENT_2026")'),"Actual file content did not render")
    await evaluate('document.querySelector(".hh-extension-tab[data-active=true] .hh-extension-tab-close").click()')
    await until(()=>closed.length===1&&guest.isDestroyed(),"App close not acknowledged after local destruction")
    assert.deepEqual(errors,[])
    console.log("PASS real Rust manager + Open File app + production preload: TOML WebView, actual repository tree, actual file content, exact close")
  }finally{
    await owner?.clear().catch(()=>{})
    await client?.close()
    window?.destroy();server?.close()
    if(manager.exitCode===null){const done=new Promise(resolve=>manager.once("exit",resolve));manager.stdin.end();const timer=setTimeout(()=>manager.kill(),5000);await done;clearTimeout(timer)}
  }
}
app.whenReady().then(run).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
process.on("exit",()=>{try{rmSync(temp,{recursive:true,force:true})}catch{}})
