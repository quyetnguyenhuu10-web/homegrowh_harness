/* Mounted SDK + real render buffer, bundled with the production React resolver.
 * Run after SDK + Workspace Frontend build. No inference/network is required. */
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { createRequire } = require("node:module")
const { resolve, join } = require("node:path")
const { readFileSync, writeFileSync, mkdtempSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")

const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const hostRequire = createRequire(resolve(root, "host/desktop/package.json"))
  const profile = mkdtempSync(join(tmpdir(), "hh-tool-entrance-"))
  const env = { ...process.env, HH_TOOL_ENTRANCE_PROFILE: profile }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const { browserReactPeers } = require(resolve(root, "plugins/chat-workspace/scripts/react-peers.ts"))
    ;(async () => {
      await hostRequire("esbuild").build({
        stdin: { resolveDir: root, loader: "tsx", contents: `
import React, {useEffect} from "react"
import {createRoot} from "react-dom/client"
import {ChatContainer} from "./package/chat-ui-react/dist/presentation/chat_container/container.public.js"
import {createChatRenderBuffer, selectionCore} from "./workspace-frontend/src/ui/presentation.public.js"
const parent = (id, statusMessage) => ({type:"tool",id,callId:id,name:"execute_reason",payload:{statusMessage},sendId:"native-send"})
const child = (id, parentId, status="completed", output="") => ({type:"tool",id,callId:parentId+"/child/"+id,name:"read",payload:{filePath:id+".ts",output},sendId:"native-send",lifecycle:{status,startedAtMs:100,...(status==="completed"?{finishedAtMs:101}:{})}})
const buffer=createChatRenderBuffer([parent("old","History"),child("old-read","old"),{type:"reply",id:"old-reply",content:"Done"}])
function Fixture(){
  useEffect(()=>{window.toolProbe={
    fast(){buffer.append([parent("live","Inspect"),child("fast-read","live")])},
    update(){buffer.update("fast-read",child("fast-read","live","completed","updated"))},
    running(){buffer.append([child("running-read","live","running")])},
    finish(){buffer.update("running-read",child("running-read","live","completed","finished"))},
    next(){buffer.append([parent("next","Next Execute"),child("next-read","next")])},
    rapid(){buffer.batch([{type:"append",items:[child("batch-read","next","running")]},{type:"update",id:"batch-read",item:child("batch-read","next","completed")}])},
    restore(){buffer.reconcileSnapshot([...buffer.snapshot(),parent("saved","Restored"),child("saved-read","saved")],undefined,{requestId:0,hasMore:false,hasOlder:false,hasNewer:false})}
  }},[])
  return <div className="hh-ui"><ChatContainer selectionCore={selectionCore} composerComponent={()=>null} renderBuffer={buffer} inputBuffer={{push(){}}} showHeader={false} streamAnimation="flowtoken-fade"/></div>
}
createRoot(document.getElementById("root")).render(<Fixture/>)
` },
        outfile: join(profile, "fixture.js"), bundle: true, platform: "browser", format: "iife",
        target: "chrome130", plugins: [browserReactPeers], loader: {".svg":"dataurl",".png":"dataurl",".woff":"dataurl",".woff2":"dataurl",".ttf":"dataurl"},
        define: {"process.env.NODE_ENV": JSON.stringify("production")},
      })
      writeFileSync(join(profile, "index.html"), '<!doctype html><meta charset="utf-8"><style>'+
        readFileSync(resolve(root, "workspace-frontend/dist/runtime.public.css"), "utf8")+
        '</style><div id="root"></div><script src="./fixture.js"></script>')
      const result = spawnSync(hostRequire("electron"), [__filename], {cwd:root,env,windowsHide:true,stdio:"inherit",timeout:30_000})
      if(result.error)throw result.error
      process.exitCode = result.status ?? 1
    })().catch(error=>{console.error(error);process.exitCode=1}).finally(()=>rmSync(profile,{recursive:true,force:true}))
  } catch(error) {
    rmSync(profile,{recursive:true,force:true})
    throw error
  }
} else {
  const {app,BrowserWindow}=require("electron")
  app.disableHardwareAcceleration()
  app.setPath("userData",join(process.env.HH_TOOL_ENTRANCE_PROFILE,"electron-profile"))
  async function run(){
    await app.whenReady()
    const win=new BrowserWindow({show:false,width:800,height:600,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,offscreen:true}})
    try{
      await win.loadFile(join(process.env.HH_TOOL_ENTRANCE_PROFILE,"index.html"))
      const result=await win.webContents.executeJavaScript(`(async()=>{
        const frames=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
        const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
        for(let i=0;i<60&&!window.toolProbe;i++)await frames()
        if(!window.toolProbe)throw Error("React fixture not ready")
        const row=id=>document.querySelector('.tool-group__content > [data-row-id="'+id+'"]')
        const info=id=>{const r=row(id),node=r?.querySelector(':scope > .tool-sweep'),css=node&&getComputedStyle(node)
          return {exists:!!node,fade:r?.dataset.toolEntering??null,gradient:node?.dataset.toolSweep??null,name:css?.animationName,opacity:Number(css?.opacity),position:parseFloat(css?.maskPosition),width:node?.getBoundingClientRect().width}}
        const old=info("old-read")
        window.toolProbe.fast();await frames()
        const fast=info("fast-read"), original=row("fast-read")
        await wait(100)
        const middle=info("fast-read")
        window.toolProbe.update();await frames()
        const updated=info("fast-read"),same=original===row("fast-read")
        await wait(500)
        const settled=info("fast-read")
        window.toolProbe.running();await frames()
        const running=info("running-read")
        window.toolProbe.finish();await frames();await wait(850)
        const completed=info("running-read")
        window.toolProbe.next();await frames()
        const next=info("next-read")
        document.querySelector('.execute-reason-branch[data-row-id="live"] .execute-reason-label').click();await frames()
        const reopened=info("fast-read"),reopenedRunning=info("running-read")
        window.toolProbe.rapid();await frames()
        const rapid=info("batch-read")
        await wait(500)
        window.toolProbe.restore();await frames()
        const restored=info("saved-read")
        return {old,fast,middle,updated,same,settled,running,completed,next,reopened,reopenedRunning,rapid,restored}
      })()`)
      console.log(JSON.stringify(result,null,2))
      const hasFade=state=>{assert.equal(state.fade,"true");assert.match(state.name,/ft-fadeIn/);assert.match(state.name,/hh-tool-flow-reveal/)}
      const noGradient=state=>assert.equal(state.gradient,null)
      const staticRow=state=>{assert.equal(state.fade,null);noGradient(state);assert.equal(state.name,"none")}
      staticRow(result.old)
      hasFade(result.fast);noGradient(result.fast);hasFade(result.middle)
      assert.ok(result.fast.opacity<1 && result.middle.opacity>result.fast.opacity)
      assert.ok(result.fast.position>result.middle.position)
      assert.equal(result.fast.width,result.middle.width)
      assert.equal(result.same,true);noGradient(result.updated)
      staticRow(result.settled)
      hasFade(result.running);assert.equal(result.running.gradient,"active")
      staticRow(result.completed)
      hasFade(result.next);noGradient(result.next)
      staticRow(result.reopened);staticRow(result.reopenedRunning)
      hasFade(result.rapid);noGradient(result.rapid)
      staticRow(result.restored)
      console.log("PASS: mounted Chromium buffer -> React -> FlowToken; no completed gradient replay, no history fade")
    }finally{win.destroy()}
  }
  run().then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
}
