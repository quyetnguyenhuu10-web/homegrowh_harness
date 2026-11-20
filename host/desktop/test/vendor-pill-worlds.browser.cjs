/* Probe the actual Electron contextIsolation boundary between a Host preload
 * and the extension's normal page world. Do not replace this with a Node DOM
 * shim: Chromium intentionally isolates event-specific JavaScript objects. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { mkdirSync, writeFileSync } = require("node:fs")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const env = {...process.env}
  delete env.ELECTRON_RUN_AS_NODE
  const run = spawnSync(require("electron"),[__filename], {
    cwd:root,env,windowsHide:true,stdio:"inherit",timeout:30000,
  })
  if (run.error) console.error(run.error)
  process.exit(run.status ?? 1)
}
const {app,BrowserWindow,ipcMain}=require("electron")
app.disableHardwareAcceleration()
async function run() {
  const temp=resolve(root,"host/desktop/.local/vendor-pill-worlds")
  mkdirSync(temp,{recursive:true})
  writeFileSync(resolve(temp,"preload.cjs"),`
    const {ipcRenderer}=require("electron");
    window.addEventListener("hh:vendor-pill-state", event => {
      const data=event.detail;
      ipcRenderer.send("vendor-pill-world-probe", {side:"preload-state",
        detailType:typeof data,detailIsNull:data===null,
        extensionId:data?.extensionId??null,props:data?Object.keys(data):[]});
      Promise.resolve().then(async()=>{
        let raw, copied;
        try { raw=await ipcRenderer.invoke("vendor-pill-world-send",data) }
        catch(error) { raw="ERROR:"+String(error.message??error) }
        try { copied=await ipcRenderer.invoke("vendor-pill-world-send",{
          extensionId:data?.extensionId,x:data?.x,y:data?.y,expanded:data?.expanded
        }) }
        catch(error) { copied="ERROR:"+String(error.message??error) }
        ipcRenderer.send("vendor-pill-world-probe",{side:"preload-ipc-clone",raw,copied});
      });
    });
    ipcRenderer.on("vendor-pill-world-action", (_event,value)=>{
      window.dispatchEvent(new CustomEvent("hh:vendor-pill-action",{detail:value}));
    });
  `)
  const win=new BrowserWindow({width:560,height:400,show:false,webPreferences:{
    preload:resolve(temp,"preload.cjs"),contextIsolation:true,sandbox:true,
    nodeIntegration:false,backgroundThrottling:false,
  }})
  const messages=[]
  ipcMain.handle("vendor-pill-world-send",(_event,value)=>({ok:true,extensionId:value.extensionId}))
  ipcMain.on("vendor-pill-world-probe",(_event,data)=>messages.push(data))
  try {
    await win.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(`
      <body><div id="root"></div><script>
        window.addEventListener("hh:vendor-pill-action",e=>{
          document.body.dataset.guestAction=JSON.stringify(e.detail??null);
        });
        window.dispatchEvent(new CustomEvent("hh:vendor-pill-state",{detail:{
          extensionId:"codex-gateway",x:120,y:80,expanded:true
        }}));
      </script></body>`))
    await new Promise(done=>setTimeout(done,100))
    win.webContents.send("vendor-pill-world-action",{extensionId:"codex-gateway",action:"toggle"})
    await new Promise(done=>setTimeout(done,200))
    const action=await win.webContents.executeJavaScript("document.body.dataset.guestAction")
    console.log("Context isolation event proof:",JSON.stringify({messages,action}))
    assert.ok(messages.some(m=>m.side==="preload-state"),"Preload listener must receive event")
    assert.ok(action,"Page listener must receive event")
  } finally {win.destroy();app.quit()}
}
app.whenReady().then(run).catch(cause=>{console.error(cause);app.exit(1)})
