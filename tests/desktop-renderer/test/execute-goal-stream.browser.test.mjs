import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { browserReactPeers } from "../../../plugins/chat-workspace/scripts/react-peers.ts"

const require = createRequire(new URL("../../../host/desktop/package.json", import.meta.url))
const { build } = require("esbuild")

test("production ChatContainer paints Goal entrance and growing rail before session metadata arrives", { timeout: 30000 }, async t => {
  const chrome = [process.env.HH_CHROMIUM_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
  ].find(path => path && existsSync(path))
  if (!chrome) { t.skip("Chromium not installed"); return }
  const dir = await mkdtemp(join(tmpdir(), "hh-goal-live-"))
  let browser, ws
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  try {
    await build({ stdin: { resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "jsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { ChatContainer } from "@hh/chat-ui-react/container";
      import "@hh/chat-ui-react/chat.css";
      let rows = [{type:"user",id:"user",content:"Synthetic stream"}];
      const listeners = new Set();
      const buffer = {snapshot:()=>rows,subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn)}};
      window.appendRows = items => { rows = [...rows,...items]; for(const fn of listeners) fn({type:"append",items}); };
      window.goalParent = (id,text) => ({type:"tool",id:"parent-"+id,callId:id,name:"execute_reason",payload:{statusMessage:text}});
      window.goalChild = (id,n) => ({type:"tool",id:"child-"+id+"-"+n,callId:id+"/child/"+n,name:"read",payload:{reads:[{filePath:"src/"+n+".ts"}],files:[{filePath:"src/"+n+".ts",output:"ok"}]}});
      const root = createRoot(document.getElementById("root"));
      root.render(<ChatContainer showHeader={false} selectionCore={{}} composerComponent={()=>null} renderBuffer={buffer} inputBuffer={{push(){}}}/>);
    ` }, outfile: join(dir,"fixture.js"), bundle:true, platform:"browser", format:"iife", target:"chrome130",
    plugins:[browserReactPeers], loader:{".svg":"dataurl",".png":"dataurl",".woff":"dataurl",".woff2":"dataurl",".ttf":"dataurl"},
    define:{"process.env.NODE_ENV":"\"production\""} })
    await writeFile(join(dir,"fixture.html"), '<!doctype html><html><head><link rel="stylesheet" href="fixture.css"><style>html,body,#root{height:100%;margin:0}body{background:#191919}</style></head><body><div id="root"></div><script src="fixture.js"></script></body></html>')
    browser = spawn(chrome, ["--headless=new","--no-sandbox","--no-first-run","--disable-gpu","--disable-extensions","--remote-debugging-port=0","--window-size=1280,900",`--user-data-dir=${join(dir,"profile")}`,pathToFileURL(join(dir,"fixture.html")).href], {stdio:"ignore",windowsHide:true})
    let port, page
    for(let i=0;i<70;i++){try{port=(await readFile(join(dir,"profile","DevToolsActivePort"),"utf8")).split("\n")[0];break}catch{await sleep(100)}}
    assert.ok(port,"Chromium debugging port")
    for(let i=0;i<50;i++){try{page=(await(await fetch(`http://127.0.0.1:${port}/json`)).json()).find(x=>x.type==="page"&&x.url.includes("fixture.html"));if(page)break}catch{}await sleep(100)}
    assert.ok(page,"production fixture page")
    ws=new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve,reject)=>{ws.addEventListener("open",resolve,{once:true});ws.addEventListener("error",reject,{once:true})})
    let serial=0
    const pending=new Map()
    ws.addEventListener("message", event=>{const packet=JSON.parse(event.data);const resolve=pending.get(packet.id);if(resolve){pending.delete(packet.id);resolve(packet)}})
    const evaluate=async expression=>{
      const packet=await new Promise(resolve=>{const id=++serial;pending.set(id,resolve);ws.send(JSON.stringify({id,method:"Runtime.evaluate",params:{expression,returnByValue:true,awaitPromise:true}}))})
      assert.ok(!packet.error&&!packet.result?.exceptionDetails,JSON.stringify(packet))
      return packet.result.result.value
    }
    for(let i=0;i<60;i++){if(await evaluate('!!document.querySelector(".transcript-row--user")'))break;await sleep(100)}
    assert.equal(await evaluate('!!document.querySelector(".transcript-row--user")'),true)
    const result=await evaluate(`(async()=>{
      const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
      const sample=()=>{const g=document.querySelector('.goal-flag');const run=document.querySelector('.execute-reason-run');const s=getComputedStyle(g.querySelector('.goal-flag__arrival'));const rail=getComputedStyle(run,'::before');return {stage:g.dataset.goalStage,flag:s.transform,opacity:Number(s.opacity),rail:Number.parseFloat(rail.height),target:run.getBoundingClientRect().height-Number.parseFloat(rail.getPropertyValue('--execute-rail-top'))-Number.parseFloat(rail.getPropertyValue('--execute-rail-bottom')),orbit:getComputedStyle(g.querySelector('.goal-flag__orbit--inner')).transform}};
      window.appendRows([goalParent('a','Inspect code'),goalChild('a',1)]);
      await sleep(120);const first=sample();await sleep(100);const mid=sample();await sleep(600);const settled=sample();
      await sleep(180);const rotating=sample();
      window.appendRows([goalChild('a',2)]);await sleep(70);const growthStart=sample();await sleep(110);const growthMid=sample();await sleep(400);const growthEnd=sample();
      window.appendRows([{type:'reply',id:'reply',content:'Done'}]);await sleep(60);const ended=document.querySelector('.goal-flag').dataset.goalStage;
      return {first,mid,settled,rotating,growthStart,growthMid,growthEnd,ended};
    })()`)
    console.log("Actual Chromium Goal/rail samples:",JSON.stringify(result))
    assert.equal(result.first.stage,"entrance")
    assert.equal(result.mid.stage,"entrance")
    assert.ok(result.first.opacity<1 && result.mid.opacity>result.first.opacity,"Flag must fade in")
    assert.notEqual(result.first.flag,result.mid.flag,"Flag must move down")
    assert.ok(result.first.rail<result.mid.rail && result.mid.rail<result.settled.rail,"Initial rail must grow continuously")
    assert.equal(result.settled.stage,"orbit")
    assert.notEqual(result.settled.orbit,result.rotating.orbit,"Orbit must continue rotating")
    assert.ok(result.growthStart.rail<result.growthMid.rail && result.growthMid.rail<result.growthEnd.rail,"Additional tool must extend rail")
    assert.ok(Math.abs(result.growthEnd.rail-result.growthEnd.target)<1,"Rail reaches exact measured end")
    assert.equal(result.ended,"static")
  } finally {ws?.close();browser?.kill();await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100}).catch(()=>{})}
})
