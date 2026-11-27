// Real Chromium with a fake camera; never calls a real model.
const assert = require("node:assert/strict")
const {spawnSync} = require("node:child_process")
const {createServer} = require("node:http")
const {once} = require("node:events")
const {mkdtempSync,rmSync} = require("node:fs")
const {tmpdir} = require("node:os")
const {join} = require("node:path")
if (!process.versions.electron) {
  const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require("../../desktop/node_modules/electron"),[__filename],
    {env,stdio:"inherit",windowsHide:true,timeout:45000})
  if (result.error) console.error(result.error)
  process.exit(result.status ?? 1)
}
const {app,BrowserWindow,session} = require("electron")
const profile = mkdtempSync(join(tmpdir(),"hh-camera-test-"))
app.setPath("userData",profile)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch("use-fake-device-for-media-stream")
app.commandLine.appendSwitch("use-fake-ui-for-media-stream")
const wait = async (check,label) => {
  const deadline = Date.now()+10000
  while (Date.now()<deadline) {
    if (await check()) return
    await new Promise(done=>setTimeout(done,30))
  }
  throw Error(label)
}
const frame = event => "data: "+JSON.stringify(event)+"\n\n"
async function listen(server){
  server.listen(0,"127.0.0.1")
  await once(server,"listening")
  return "http://127.0.0.1:"+server.address().port
}
async function run(){
  const {createCameraServer} = await import("../server.mjs")
  const calls=[], aborted=[]
  const mock=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req) chunks.push(chunk)
    calls.push(JSON.parse(Buffer.concat(chunks)))
    const n=calls.length
    res.writeHead(200,{"Content-Type":"text/event-stream"})
    if(n===1){
      res.once("close",()=>aborted.push(n))
      res.write(frame({type:"response.output_text.delta",delta:"OLD RESULT"}))
    }else{
      res.end(frame({type:"response.output_text.delta",delta:"NEW RESULT"})+frame({type:"response.completed"}))
    }
  })
  const vendorUrl=await listen(mock)
  const {server,accessToken}=createCameraServer({vendorUrl,vendorKey:"v".repeat(48)})
  const origin=await listen(server)
  const window=new BrowserWindow({show:false,width:430,height:850,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}})
  session.defaultSession.setPermissionRequestHandler((_wc,permission,callback)=>callback(permission==="media"))
  const js=code=>window.webContents.executeJavaScript(code)
  const click=id=>js("document.getElementById("+JSON.stringify(id)+").click()")
  try{
    await window.loadURL(origin+"/#"+accessToken)
    await wait(()=>js("!document.getElementById('workspace').hidden"),"App not ready")
    assert.equal(await js("location.hash"),"")
    const snap=async expected=>{
      await click("open-camera")
      await wait(()=>js("!document.getElementById('shutter').disabled && document.getElementById('video').videoWidth > 0"),"Camera not ready")
      await click("shutter")
      await wait(()=>js("document.querySelectorAll('#draft-images .photo').length === "+expected),"Photo not captured")
      assert.equal(await js("document.getElementById('video').srcObject === null"),true)
    }
    await snap(1);await snap(2)
    await click("send")
    await wait(()=>js("document.getElementById('answer').textContent === 'OLD RESULT'"),"First stream missing")
    await snap(1)
    await click("send")
    await wait(()=>js("document.getElementById('answer').textContent === 'NEW RESULT' && document.getElementById('result-status').textContent === 'Hoàn tất'"),"Replacement result missing")
    await wait(()=>aborted.includes(1),"Old request not aborted")
    assert.equal(await js("document.querySelectorAll('#sent-images .photo').length"),1)
    assert.equal(await js("document.querySelectorAll('#draft-images .photo').length"),0)
    assert.equal(calls[0].input[0].content.length,3)
    assert.equal(calls[1].input[0].content.length,2)
    assert.equal(await js("localStorage.length + sessionStorage.length"),0)
    console.log("PASS real Chromium: camera capture x3, batch x2, old stream cancelled, replacement result, no browser storage")
  }finally{
    window.destroy()
    server.closeAllConnections();server.close()
    mock.closeAllConnections();mock.close()
  }
}
app.whenReady().then(run).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
process.on("exit",()=>{try{rmSync(profile,{recursive:true,force:true})}catch{}})
