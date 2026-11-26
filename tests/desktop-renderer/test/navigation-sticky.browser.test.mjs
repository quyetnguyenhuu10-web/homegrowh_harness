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

const { build } = createRequire(new URL("../../../host/desktop/package.json", import.meta.url))("esbuild")

test("selected conversation stays at both navigation edges without changing list order", { timeout: 30000 }, async t => {
  const chrome = [process.env.HH_CHROMIUM_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
  ].find(path => path && existsSync(path))
  if (!chrome) { t.skip("Chromium not installed"); return }
  const dir = await mkdtemp(join(tmpdir(), "hh-navigation-sticky-"))
  let browser, ws
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  try {
    await build({ stdin: { resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "jsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { ConversationNavigation } from "@hh/chat-ui-react/navigation";
      import { createConversationNavigationState } from "@hh/chat-ui-react/navigation/state";
      const makeRepo=n=>({kind:"repository",path:"D:/repo-"+n,name:"Repo "+n,conversations:Array.from({length:20},(_,i)=>({kind:"conversation",id:n+"-"+i,title:"Chat "+n+"/"+i}))});
      const items=[...Array.from({length:7},(_,i)=>makeRepo(i))];
      const state=createConversationNavigationState("3-10","D:/repo-3");
      window.requests=[];window.selection=state;
      createRoot(document.getElementById("root")).render(<div className="hh-ui" style={{width:320,height:460}}><ConversationNavigation embedded items={items} state={state} requestBuffer={{push:r=>window.requests.push(r)}}/></div>);
    ` }, outfile: join(dir,"fixture.js"), bundle:true, platform:"browser", format:"iife", target:"chrome130", plugins:[browserReactPeers], loader:{".svg":"dataurl",".png":"dataurl",".woff":"dataurl",".woff2":"dataurl",".ttf":"dataurl"}, define:{"process.env.NODE_ENV":"\"production\""} })
    await writeFile(join(dir,"fixture.html"), '<!doctype html><html><head><link rel="stylesheet" href="fixture.css"><style>html,body{margin:0}body{background:#191919}button{border:0;background:none}</style></head><body><div id="root"></div><script src="fixture.js"></script></body></html>')
    browser=spawn(chrome,["--headless=new","--no-sandbox","--no-first-run","--disable-gpu","--disable-extensions","--remote-debugging-port=0","--window-size=1000,800",`--user-data-dir=${join(dir,"profile")}`,pathToFileURL(join(dir,"fixture.html")).href],{stdio:"ignore",windowsHide:true})
    let port,page
    for(let i=0;i<70;i++){try{port=(await readFile(join(dir,"profile","DevToolsActivePort"),"utf8")).split("\n")[0];break}catch{await sleep(100)}}
    assert.ok(port,"Chromium debugging port")
    for(let i=0;i<50;i++){try{page=(await(await fetch(`http://127.0.0.1:${port}/json`)).json()).find(x=>x.type==="page"&&x.url.includes("fixture.html"));if(page)break}catch{}await sleep(100)}
    assert.ok(page,"navigation fixture page")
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
    for(let i=0;i<60;i++){if(await evaluate('!!document.querySelector("[data-selected-sticky=true]")'))break;await sleep(100)}
    const report=await evaluate(`(async()=>{
      const wait=()=>new Promise(r=>setTimeout(r,150));
      const nav=document.querySelector('.left-panel__nav');
      const source=()=>nav.querySelector('.left-panel__conversation-row:not(.left-panel__sticky-conversation):has(> .is-active)');
      const list=()=>source().closest('.left-panel__project-conversation-list');
      const box=e=>{const b=e.getBoundingClientRect();return {top:b.top,bottom:b.bottom,height:b.height}};
      const sample=()=>{const s=source(),p=nav.querySelector('.left-panel__sticky-conversation');return {edge:p?.dataset.stickyEdge??null,source:box(s),visible:box(p??s),list:box(list()),nav:box(nav),sourceHidden:getComputedStyle(s).visibility==='hidden',inert:s.inert,order:[...list().children].indexOf(s),proxyCount:nav.querySelectorAll('.left-panel__sticky-conversation').length,navScroll:nav.scrollTop,listScroll:list().scrollTop}};
      nav.scrollTop+=list().getBoundingClientRect().top-nav.getBoundingClientRect().top-40;await wait();
      list().scrollTop=0;await wait();const innerBottom=sample();
      list().scrollTop=list().scrollHeight;await wait();const innerTop=sample();
      list().scrollTop=10*32-64;await wait();const natural=sample();
      nav.scrollTop=0;await wait();const outerBottom=sample();
      nav.scrollTop=nav.scrollHeight;await wait();const outerTop=sample();
      const proxy=nav.querySelector('.left-panel__sticky-conversation');proxy.querySelector('.left-panel__conversation-actions-button').click();await wait();const menuCount=document.querySelectorAll('.left-panel__conversation-actions-menu').length;
      document.querySelector('.left-panel__conversation-actions-menu button[role=menuitem]:nth-child(2)').click();await wait();
      nav.scrollTop+=list().getBoundingClientRect().top-nav.getBoundingClientRect().top-40;await wait();const returned=sample();
      source().closest('.left-panel__project-group').querySelector('.left-panel__project-toggle').click();await wait();const collapsed={proxyCount:nav.querySelectorAll('.left-panel__sticky-conversation').length,hidden:source().closest('.left-panel__project-conversations').hidden};
      return {innerBottom,innerTop,natural,outerBottom,outerTop,returned,menuCount,requests:window.requests,collapsed};
    })()`)
    console.log("Actual sticky geometry:",JSON.stringify(report))
    const near=(a,b)=>Math.abs(a-b)<1.5
    assert.ok(near(report.innerBottom.visible.bottom,report.innerBottom.list.bottom),"inner bottom")
    assert.ok(near(report.innerTop.visible.top,report.innerTop.list.top),"inner top")
    assert.equal(report.natural.edge,null)
    assert.ok(report.natural.visible.top>report.natural.list.top+10 && report.natural.visible.bottom<report.natural.list.bottom-10,"natural position")
    assert.equal(report.outerBottom.edge,"bottom")
    assert.ok(near(report.outerBottom.visible.bottom,report.outerBottom.nav.bottom),"outer bottom")
    assert.equal(report.outerTop.edge,"top")
    assert.ok(near(report.outerTop.visible.top,report.outerTop.nav.top),"outer top")
    for(const sample of [report.outerTop,report.outerBottom]) {assert.equal(sample.sourceHidden,true);assert.equal(sample.inert,true);assert.equal(sample.proxyCount,1);assert.equal(sample.order,10)}
    assert.equal(report.returned.edge,null)
    assert.equal(report.returned.order,10)
    assert.equal(report.menuCount,1)
    assert.deepEqual(report.requests,[{type:"copy_conversation_title",conversationId:"3-10"}])
    assert.deepEqual(report.collapsed,{proxyCount:0,hidden:true})
  } finally {ws?.close();browser?.kill();await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100}).catch(()=>{})}
})
