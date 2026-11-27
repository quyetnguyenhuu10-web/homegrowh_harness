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
import React, {useEffect,useState} from "react"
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
    reply(){buffer.append([{type:"reply",id:"live-reply",content:"Next text immediately",activeSessionId:"native-send"}])},
    fresh(){buffer.append([parent("reduced","Reduced motion"),child("reduced-read","reduced")])},
    reducedReply(){buffer.append([{type:"reply",id:"reduced-reply",content:"Reduced motion text",activeSessionId:"native-send"}])},
    rapid(){buffer.batch([{type:"append",items:[child("batch-read","next","running")]},{type:"update",id:"batch-read",item:child("batch-read","next","completed")}])},
    restore(){buffer.reconcileSnapshot([...buffer.snapshot(),parent("saved","Restored"),child("saved-read","saved")],undefined,{requestId:0,hasMore:false,hasOlder:false,hasNewer:false})}
  }},[])
  return <div className="hh-ui"><ChatContainer selectionCore={selectionCore} composerComponent={()=>null} renderBuffer={buffer} inputBuffer={{push(){}}} showHeader={false} streamAnimation="flowtoken-fade"/></div>
}
const footerBuffer=createChatRenderBuffer([])
function FooterFixture(){
  const [state,setState]=useState({})
  useEffect(()=>{window.footerProbe={
    running(){const startedAtMs=Date.now()-62000;footerBuffer.append([{type:"user",id:"footer-a",inputId:"footer-a",content:"User",timestampMs:startedAtMs,activeSessionId:"footer-a"}]);setState({activeSession:{sendId:"footer-a",startedAtMs},isSendLive:id=>id==="footer-a"})},
    reply(){footerBuffer.append([{type:"reply",id:"footer-reply",sendId:"footer-a",content:"Answer"}])},
    finalizing(){setState({activityEnded:true,isSendLive:()=>false,finalizingSend:{sendId:"footer-a"}})},
    eof(){const user=footerBuffer.snapshot().find(r=>r.id==="footer-a");footerBuffer.update("footer-a",{...user,activeSessionId:undefined});footerBuffer.append([{type:"session_duration",id:"duration-a",sendId:"footer-a",firstAiRowAtMs:1000,sendStartedAtMs:1000,sessionEndedAtMs:74000,finalized:false}]);setState({activityEnded:true,isSendLive:()=>false})},
    seal(){footerBuffer.update("duration-a",{type:"session_duration",id:"duration-a",sendId:"footer-a",firstAiRowAtMs:1000,sendStartedAtMs:1000,sessionEndedAtMs:74000,finalized:true})},
    noTimes(){setState({activityEnded:true,isSendLive:()=>false,finalizingSend:{sendId:"footer-b"}})},
    fail(){setState({activityEnded:true,isSendLive:()=>false})},
    next(){const startedAtMs=Date.now()-2000;footerBuffer.append([{type:"user",id:"footer-c",inputId:"footer-c",content:"New send",timestampMs:startedAtMs,activeSessionId:"footer-c"}]);setState({activeSession:{sendId:"footer-c",startedAtMs},isSendLive:id=>id==="footer-c",finalizingSend:{sendId:"footer-b"}})}
  }},[])
  return <ChatContainer conversationId="footer-test" selectionCore={selectionCore} composerComponent={()=>null} renderBuffer={footerBuffer} inputBuffer={{push(){}}} showHeader={false} onCopySession={async()=>{}} onRateSession={async()=>{}} {...state}/>
}
createRoot(document.getElementById("root")).render(<Fixture/>);
window.mountFooter=()=>createRoot(document.getElementById("root")).render(<FooterFixture/>);
const compBuffer=createChatRenderBuffer([])
const longText=Array.from({length:25},(_,i)=>"Paragraph "+i+" of streamed text.").join("\\n\\n")
function CompensationFixture(){
  const [state,setState]=useState({})
  const user=id=>({type:"user",id,inputId:id,content:"Send",timestampMs:Date.now(),activeSessionId:id})
  const token=(id,type,frame,content,sendId="comp-a")=>({type,id,sendId,content,streamId:id,tokenStream:{ownerId:id,frame},...(type==="thinking"?{lifecycle:{status:"running",startedAtMs:Date.now()}}:{})})
  const status=(id,n,sendId="comp-a")=>[{...parent(id,id),sendId},...Array.from({length:n},(_,i)=>({...child(id+"-read-"+i,id),sendId}))]
  useEffect(()=>{window.compProbe={
    start(){compBuffer.append([user("comp-a"),...status("comp-status",12)]);setState({activeSession:{sendId:"comp-a",startedAtMs:Date.now()},isSendLive:id=>id==="comp-a"})},
    auto(){compBuffer.append([token("comp-reply","reply",1,"Short response")])},
    advance(frame,content){compBuffer.update("comp-reply",token("comp-reply","reply",frame,content))},
    tall(){compBuffer.update("comp-reply",token("comp-reply","reply",2,longText))},
    shrink(){compBuffer.update("comp-reply",token("comp-reply","reply",3,"Short response"))},
    staleShrink(){compBuffer.update("comp-reply",token("comp-reply","reply",4,longText));},
    sameFrame(){compBuffer.update("comp-reply",token("comp-reply","reply",4,"Short response"))},
    thinking(){compBuffer.append([token("comp-thought","thinking",1,longText)])},
    thinkingShrink(){compBuffer.update("comp-thought",token("comp-thought","thinking",2,"Short thought"))},
    thinkingGrow(){compBuffer.update("comp-thought",token("comp-thought","thinking",3,longText))},
    bothGrow(){compBuffer.batch([{type:"update",id:"comp-reply",item:token("comp-reply","reply",5,longText)},{type:"update",id:"comp-thought",item:token("comp-thought","thinking",4,longText)}])},
    bothShrink(){compBuffer.batch([{type:"update",id:"comp-reply",item:token("comp-reply","reply",6,"Short response")},{type:"update",id:"comp-thought",item:token("comp-thought","thinking",5,"Short thought")}])},
    end(){setState({activityEnded:true,isSendLive:()=>false})},
    next(){compBuffer.append([user("comp-b"),...status("comp-next",12,"comp-b")]);setState({activeSession:{sendId:"comp-b",startedAtMs:Date.now()},isSendLive:id=>id==="comp-b"})},
    nextParent(){compBuffer.append([{...parent("comp-next-execute","Next distinct Execute"),sendId:"comp-b"}])},
    nextAuto(){compBuffer.batch([{type:"append",items:[{...child("comp-next-batch","comp-next-execute"),sendId:"comp-b",payload:{reads:[{filePath:"one.ts"},{filePath:"two.ts"}]}}]},{type:"trim_start",count:1}])},
    nextTall(){compBuffer.append([token("comp-next-text","reply",1,longText,"comp-b")])},
    nextSnapshot(){const {tokenStream,...final}=token("comp-next-text","reply",2,"Short final snapshot","comp-b");compBuffer.update("comp-next-text",final)},
    nextRolling(){compBuffer.batch([{type:"append",items:[token("comp-next-extra","thinking",1,"New thought","comp-b")]},{type:"trim_start",count:1}])},
    newer(){compBuffer.append([user("comp-c")]);setState({activeSession:{sendId:"comp-c",startedAtMs:Date.now()},isSendLive:id=>id==="comp-c"})},
    reducedStart(){compBuffer.append(status("comp-reduced",12,"comp-c"))},
    reducedAuto(){compBuffer.append([token("comp-reduced-reply","reply",1,"Short response","comp-c")])},
    history(){compBuffer.reconcileSnapshot([...compBuffer.snapshot()],undefined,{requestId:0,hasMore:false,hasOlder:false,hasNewer:false})}
  }},[])
  return <ChatContainer conversationId="comp-test" selectionCore={selectionCore} composerComponent={()=>null} renderBuffer={compBuffer} inputBuffer={{push(){}}} showHeader={false} streamAnimation="flowtoken-fade" {...state}/>
}
window.mountCompensation=()=>createRoot(document.getElementById("root")).render(<CompensationFixture/>);
const spacingBuffer=createChatRenderBuffer([
  {type:"reply",id:"space-before",content:"Reply before"},
  ...[1,2,3,4].flatMap(n=>[parent("space-"+n,"Status "+n),child("space-read-"+n,"space-"+n)]),
  {type:"thinking",id:"space-thought",content:"Thinking between"},
  parent("space-last","Final status"),child("space-last-read","space-last"),
  {type:"reply",id:"space-after",content:"Reply after"}
]);
window.mountSpacing=()=>createRoot(document.getElementById("root")).render(<ChatContainer selectionCore={selectionCore} composerComponent={()=>null} renderBuffer={spacingBuffer} inputBuffer={{push(){}}} showHeader={false}/>);
` },
        outfile: join(profile, "fixture.js"), bundle: true, platform: "browser", format: "iife",
        target: "chrome130", plugins: [browserReactPeers], loader: {".svg":"dataurl",".png":"dataurl",".woff":"dataurl",".woff2":"dataurl",".ttf":"dataurl"},
        define: {"process.env.NODE_ENV": JSON.stringify("production")},
      })
      writeFileSync(join(profile, "index.html"), '<!doctype html><meta charset="utf-8"><style>'+
        readFileSync(resolve(root, "workspace-frontend/dist/runtime.public.css"), "utf8")+
        readFileSync(resolve(root, "package/chat-ui-react/dist/presentation/chat_container/tool_group_spacing.css"), "utf8")+
        readFileSync(resolve(root, "package/chat-ui-react/dist/presentation/chat_container/theme.css"), "utf8")+
        readFileSync(resolve(root, "package/chat-ui-react/dist/presentation/chat_container/styles.css"), "utf8")+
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
        // Let the initial viewport subscription and layout commit settle
        // before admitting the first live append in this fixture.
        await wait(120);await frames()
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
        const branch=id=>document.querySelector('.execute-reason-branch[data-row-id="'+id+'"]')
        const content=id=>branch(id).querySelector('.execute-reason-children')
        const height=node=>node.getBoundingClientRect().height
        const collapsing=content("live")
        const beforeReopen=height(collapsing)
        const immediate={height:beforeReopen,hidden:collapsing.hidden,inert:collapsing.inert,
          nextVisible:height(branch("next"))>0,motion:collapsing.dataset.statusMotion??null,animations:collapsing.getAnimations().length,
          nextMotion:branch("next").querySelector('.execute-reason-label').getAnimations().some(a=>a.effect.getTiming().duration===180)}
        const goalState=id=>{const node=branch(id),rail=getComputedStyle(node,'::before');return {active:node.dataset.executeActive,marker:!!node.querySelector(':scope > .execute-reason-marker'),rail:rail.content,railTop:rail.top}}
        const goals={old:goalState('old'),previous:goalState('live'),active:goalState('next'),sharedRail:getComputedStyle(branch('next').parentElement,'::before').display}
        branch("live").querySelector('.execute-reason-label').click();await frames()
        const reopenedHeight=height(collapsing)
        const reopened=info("fast-read"),reopenedRunning=info("running-read")
        const reopenedGoal=goalState('live')
        window.toolProbe.rapid();await frames()
        const rapid=info("batch-read")
        await wait(500)
        const reopenedFinal={height:height(collapsing),hidden:collapsing.hidden,inert:collapsing.inert, same:original===row("fast-read")}
        const closing=content("next")
        window.toolProbe.reply();await frames()
        const reply=document.querySelector('[data-row-id="live-reply"]')
        const replyImmediate={exists:!!reply,text:reply?.textContent,hidden:closing.hidden,height:height(closing),inert:closing.inert,
          motion:closing.dataset.statusMotion??null,animations:closing.getAnimations().length,entrance:reply?.firstElementChild.getAnimations().some(a=>a.effect.getTiming().duration===180)}
        const endedGoal=goalState('next')
        const collapsed={hidden:closing.hidden,height:height(closing),inert:closing.inert,
          same:!!row("next-read"),padding:getComputedStyle(branch("next").querySelector('.execute-reason-label')).paddingBottom}
        window.toolProbe.restore();await frames()
        const restored=info("saved-read")
        return {old,fast,middle,updated,same,settled,running,completed,next,reopened,reopenedRunning,rapid,restored,
          immediate,reopenedHeight,reopenedFinal,replyImmediate,collapsed,goals,reopenedGoal,endedGoal}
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
      assert.deepEqual(result.immediate,{height:0,hidden:true,inert:true,nextVisible:true,motion:null,animations:0,nextMotion:false})
      for(const previous of [result.goals.old,result.goals.previous,result.reopenedGoal,result.endedGoal]){
        assert.equal(previous.active,'false');assert.equal(previous.marker,false);assert.equal(previous.rail,'none')
      }
      assert.equal(result.goals.active.active,'true');assert.equal(result.goals.active.marker,true);assert.equal(result.goals.active.rail,'""');assert.equal(result.goals.active.railTop,'36.4875px');assert.equal(result.goals.sharedRail,'none')
      assert.ok(result.reopenedHeight>0)
      assert.equal(result.reopenedFinal.hidden,false);assert.equal(result.reopenedFinal.inert,false);assert.equal(result.reopenedFinal.same,true)
      assert.ok(result.reopenedFinal.height>result.immediate.height)
      assert.equal(result.replyImmediate.exists,true);assert.match(result.replyImmediate.text,/Next text immediately/)
      assert.equal(result.replyImmediate.hidden,true);assert.equal(result.replyImmediate.inert,true);assert.equal(result.replyImmediate.motion,null);assert.equal(result.replyImmediate.entrance,false)
      assert.equal(result.replyImmediate.height,0);assert.equal(result.replyImmediate.animations,0)
      assert.deepEqual(result.collapsed,{hidden:true,height:0,inert:true,same:true,padding:"0px"})
      win.webContents.debugger.attach("1.3")
      await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]})
      const reduced=await win.webContents.executeJavaScript(`(async()=>{
        const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
        window.toolProbe.fresh();await frame();const body=document.querySelector('[data-row-id="reduced"] .execute-reason-children')
        window.toolProbe.reducedReply();await frame();const reply=document.querySelector('[data-row-id="reduced-reply"]')
        return {hidden:body.hidden,height:body.getBoundingClientRect().height,motion:body.dataset.statusMotion??null,
          entrance:reply.firstElementChild.getAnimations().some(a=>a.effect.getTiming().duration===180)}
      })()`)
      assert.deepEqual(reduced,{hidden:true,height:0,motion:null,entrance:false})
      win.webContents.debugger.detach()
      const footer=await win.webContents.executeJavaScript(`(async()=>{
        const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
        const wait=ms=>new Promise(r=>setTimeout(r,ms))
        // Mount a separate fixture after the earlier animation regression.
        const root=document.getElementById("root");root.id="tool-root";
        const fresh=document.createElement("div");fresh.id="root";fresh.className="hh-ui";document.body.append(fresh);root.style.display="none";
        window.mountFooter();for(let i=0;i<50&&!window.footerProbe;i++)await frame();await wait(120);
        const f=id=>fresh.querySelector('.chat-work-duration[data-send-id="'+id+'"]')
        const info=id=>{const n=f(id);return n?{mode:n.dataset.durationMode,text:n.textContent,buttons:n.querySelectorAll("button").length,height:n.getBoundingClientRect().height,icon:!!n.querySelector(".chat-work-duration__icon")}:null}
        window.footerProbe.running();await frame();const original=f("footer-a"),running=info("footer-a");
        window.footerProbe.reply();await frame();const sameAfterAppend=original===f("footer-a");
        window.footerProbe.finalizing();await frame();const finalizing=info("footer-a"),sameAfterFinish=original===f("footer-a");
        await wait(1100);const frozen=info("footer-a");
        window.footerProbe.eof();await frame();const eof=info("footer-a"),sameAfterEof=original===f("footer-a");
        window.footerProbe.seal();await frame();const sealed=info("footer-a"),sameAfterSeal=original===f("footer-a");
        window.footerProbe.noTimes();await frame();const noTimes=info("footer-b");
        window.footerProbe.fail();await frame();const failed=info("footer-b");
        window.footerProbe.next();await frame();const next=info("footer-c"),stale=info("footer-b");
        return {running,finalizing,frozen,eof,sealed,noTimes,failed,next,stale,sameAfterAppend,sameAfterFinish,sameAfterEof,sameAfterSeal}
      })()`)
      console.log(JSON.stringify(footer,null,2))
      assert.equal(footer.running.mode,"approximate");assert.equal(footer.running.icon,true)
      assert.equal(footer.finalizing.mode,"finalizing");assert.equal(footer.finalizing.icon,false);assert.equal(footer.finalizing.buttons,0)
      assert.match(footer.finalizing.text,/Đang chốt phiên · /);assert.equal(footer.frozen.text,footer.finalizing.text)
      assert.equal(footer.eof.mode,"finalizing");assert.equal(footer.eof.text,"Đang chốt phiên · 1p 13s");assert.equal(footer.eof.buttons,0)
      assert.equal(footer.sealed.mode,"finalized");assert.equal(footer.sealed.text,"1p 13s");assert.equal(footer.sealed.buttons,3)
      assert.ok([footer.sameAfterAppend,footer.sameAfterFinish,footer.sameAfterEof,footer.sameAfterSeal].every(Boolean))
      assert.ok([footer.finalizing,footer.eof,footer.sealed].every(x=>Math.abs(x.height-footer.running.height)<1))
      assert.equal(footer.noTimes.text,"Đang chốt phiên");assert.equal(footer.noTimes.buttons,0);assert.equal(footer.failed,null)
      assert.equal(footer.next.mode,"approximate");assert.equal(footer.stale,null)
      const comp=await win.webContents.executeJavaScript(`(async()=>{
        const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
        const wait=ms=>new Promise(r=>setTimeout(r,ms))
        const root=document.getElementById("root");root.id="footer-root";root.style.display="none";
        const fresh=document.createElement("div");fresh.id="root";fresh.className="hh-ui";document.body.append(fresh);
        window.mountCompensation();for(let i=0;i<50&&!window.compProbe;i++)await frame();await wait(120);
        const p=window.compProbe, spacer=()=>fresh.querySelector(".session-compensation-spacer"), reserve=()=>spacer().getBoundingClientRect().height;
        const row=id=>fresh.querySelector('[data-row-id="'+id+'"]'), height=id=>row(id).getBoundingClientRect().height;
        const info=()=>({reserve:reserve(),total:fresh.querySelector(".chat-transcript:not(.chat-transcript--staged)").scrollHeight,floor:fresh.querySelector(".transcript-inner").style.minHeight,rows:[...fresh.querySelectorAll(".transcript-row")].map(n=>n.style.minHeight).filter(Boolean)});
        p.start();await frame();const initial=info();
        const label=()=>row("comp-status").querySelector(".execute-reason-label");
        label().click();await frame();const manual=info();label().click();await frame();
        const statusBefore=height("comp-status");p.auto();await wait(300);await frame();const auto={...info(),before:statusBefore,after:height("comp-status")};
        p.tall();await frame();await frame();const growth=info(),tall=height("comp-reply");
        p.shrink();await frame();await frame();const token={...info(),before:tall,after:height("comp-reply")};
        p.staleShrink();await frame();await frame();const afterGrowth=info();p.sameFrame();await frame();await frame();const sameFrame=info();
        p.thinking();await frame();await frame();const thoughtBefore=height("comp-thought");p.thinkingShrink();await frame();await frame();const thought={...info(),before:thoughtBefore,after:height("comp-thought")};
        p.thinkingGrow();await frame();await frame();const thinkingGrowth=info();
        row("comp-thought").querySelector(".chat-thinking__summary").click();await frame();const manualThinking=info();
        row("comp-thought").querySelector(".chat-thinking__summary").click();await frame();
        // Recreate a positive reserve from an advancing frame at the actual tail.
        p.thinkingShrink();await frame();await frame(); // stale frame: cannot earn credit
        const staleThinking=info();
        p.bothGrow();await frame();await frame();const bothBefore=height("comp-reply")+height("comp-thought");
        p.bothShrink();await frame();await frame();const both={...info(),before:bothBefore,after:height("comp-reply")+height("comp-thought")};
        p.next();await frame();const newSend=info();
        const previousStatus=fresh.querySelector('.execute-reason-branch[data-row-id="comp-next"] .execute-reason-children');
        p.nextParent();await frame();const waitingForChild={hidden:previousStatus.hidden,expanded:!previousStatus.inert,visible:!!fresh.querySelector('.execute-reason-branch[data-row-id="comp-next-execute"]')};
        p.nextAuto();await frame();const successor=fresh.querySelector('.execute-reason-branch[data-row-id="comp-next-execute"]');
        const executeHandoff={hidden:previousStatus.hidden,motion:previousStatus.dataset.statusMotion??null,visible:!!successor,entrance:successor?.querySelector('.execute-reason-label').getAnimations().some(a=>a.effect.getTiming().duration===180),expandedChildren:successor?.querySelectorAll('.tool-group__content > .transcript-row[data-row-id*="comp-next-batch:read:"]').length};
        await wait(300);await frame();const nextReserve=info();
        p.nextTall();await frame();await frame();const snapshotBefore=info();p.nextSnapshot();await frame();await frame();const snapshotAfter=info();
        p.nextRolling();await frame();const rollingReserve=info();
        p.end();await frame();const releasing={...info(),animation:spacer().getAnimations().some(a=>a.effect.getTiming().duration===220)};
        await wait(300);await frame();const released=info();
        p.newer();await frame();const newer=info();
        return {initial,manual,auto,growth,token,afterGrowth,sameFrame,thought,thinkingGrowth,manualThinking,staleThinking,both,newSend,nextReserve,snapshotBefore,snapshotAfter,rollingReserve,releasing,released,newer,waitingForChild,executeHandoff}
      })()`)
      console.log(JSON.stringify(comp,null,2))
      assert.equal(comp.initial.reserve,0);assert.equal(comp.manual.reserve,0)
      assert.ok(comp.auto.before>comp.auto.after && comp.auto.reserve>0,"Auto collapse must credit actual geometry")
      assert.equal(comp.growth.reserve,0);assert.ok(comp.token.before>comp.token.after && comp.token.reserve>0,"Advancing Reply frame must credit shrink")
      assert.equal(comp.afterGrowth.reserve,0);assert.equal(comp.sameFrame.reserve,0)
      assert.ok(comp.thought.before>comp.thought.after && comp.thought.reserve>0,"Advancing Thinking frame must credit shrink")
      assert.equal(comp.thinkingGrowth.reserve,0);assert.equal(comp.manualThinking.reserve,0);assert.equal(comp.staleThinking.reserve,0)
      assert.ok(comp.both.before>comp.both.after && Math.abs(comp.both.reserve-(comp.both.before-comp.both.after))<1,"Both advancing frames must be credited together")
      assert.equal(comp.newSend.reserve,0);assert.ok(comp.nextReserve.reserve>0);assert.equal(comp.releasing.animation,true);assert.equal(comp.released.reserve,0);assert.equal(comp.newer.reserve,0)
      assert.ok(comp.snapshotAfter.reserve>0 && comp.snapshotAfter.total>=comp.snapshotBefore.total-1,"Final same-stream snapshot must preserve physical scroll height")
      assert.ok(comp.rollingReserve.reserve>0 && comp.rollingReserve.reserve<comp.snapshotAfter.reserve,"Rolling append + trim must consume reserve, not reset it")
      assert.deepEqual(comp.waitingForChild,{hidden:false,expanded:true,visible:false})
      assert.deepEqual(comp.executeHandoff,{hidden:true,motion:null,visible:true,entrance:false,expandedChildren:2})
      assert.ok(Object.values(comp).filter(x=>"floor" in x).every(x=>x.floor==="" && x.rows.length===0),"Production rows and transcript must not have min-height floors")
      win.webContents.debugger.attach("1.3")
      await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]})
      const reducedComp=await win.webContents.executeJavaScript(`(async()=>{
        const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const p=window.compProbe, root=document.getElementById("root"), spacer=root.querySelector(".session-compensation-spacer");
        const reserve=()=>root.querySelector(".session-compensation-spacer").getBoundingClientRect().height;
        p.reducedStart();await frame();const branch=root.querySelector('[data-row-id="comp-reduced"] .execute-reason-children');const before={height:branch.getBoundingClientRect().height,hidden:branch.hidden,rows:[...root.querySelectorAll('.transcript-inner > .transcript-row')].map(n=>[n.dataset.rowId,n.getBoundingClientRect().height])};p.reducedAuto();await frame();const collapse=reserve();
        const hidden=root.querySelector('[data-row-id="comp-reduced"] .execute-reason-children').hidden;const after={same:spacer===root.querySelector(".session-compensation-spacer"),connected:spacer.isConnected,style:root.querySelector(".session-compensation-spacer").style.height,old:spacer.style.height,animations:root.querySelector(".session-compensation-spacer").getAnimations().map(a=>a.effect.getTiming())};
        p.history();await frame();const history=reserve();
        return {before,after,collapse,hidden,history,animations:root.querySelector(".session-compensation-spacer").getAnimations().length}
      })()`)
      win.webContents.debugger.detach()
      console.log(JSON.stringify({reducedComp},null,2))
      assert.ok(reducedComp.collapse>0);assert.equal(reducedComp.hidden,true);assert.equal(reducedComp.history,0);assert.equal(reducedComp.animations,0)
      const spacing=await win.webContents.executeJavaScript(`(async()=>{
        const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const wait=ms=>new Promise(r=>setTimeout(r,ms));
        const old=document.getElementById("root");old.id="comp-root";old.style.display="none";
        const fresh=document.createElement("div");fresh.id="root";fresh.className="hh-ui";document.body.append(fresh);
        window.mountSpacing();await wait(120);await frame();
        const container=fresh.querySelector('.hh-chat-container');
        const labels=[...fresh.querySelectorAll('.execute-reason-label')].slice(0,4);
        labels[3].click();await wait(260);await frame();
        const textLeft=n=>{const walker=document.createTreeWalker(n,NodeFilter.SHOW_TEXT);while(walker.nextNode()){if(walker.currentNode.textContent.trim()){const range=document.createRange();range.selectNodeContents(walker.currentNode);return range.getBoundingClientRect().left}}throw Error('Missing text')};
        const state=()=>labels.map(n=>({expanded:n.getAttribute('aria-expanded'),padding:getComputedStyle(n).paddingTop,margin:getComputedStyle(n.parentElement).marginBottom,marker:!!n.parentElement.querySelector('.execute-reason-marker'),rail:getComputedStyle(n.parentElement,'::before').content,left:textLeft(n)}));
        const compact=state();
        labels[1].click();await wait(260);await frame();const open=state();
        labels[1].click();await wait(260);await frame();const reclosed=state();
        const rows=[...fresh.querySelectorAll('.transcript-inner > .transcript-row')];
        const boundaries=()=>rows.slice(0,4).map(n=>parseFloat(getComputedStyle(n).paddingBottom));
        const added=boundaries();container.style.setProperty('--execute-text-boundary-extra','0px');const base=boundaries();container.style.removeProperty('--execute-text-boundary-extra');
        const replyLeft=textLeft(fresh.querySelector('[data-row-id="space-before"] [data-markdown-renderer="streamdown"]'));
        const thinkingLeft=textLeft(fresh.querySelector('[data-row-id="space-thought"] .chat-thinking__title'));
        return {compact,open,reclosed,added,base,replyLeft,thinkingLeft}
      })()`)
      console.log(JSON.stringify({spacing},null,2))
      assert.deepEqual(spacing.compact.map(x=>x.expanded),['false','false','false','true'])
      assert.deepEqual(spacing.compact.map(x=>x.padding),['0px','0px','0px','9px'])
      assert.deepEqual(spacing.open.map(x=>x.padding),['0px','9px','9px','9px'])
      assert.deepEqual(spacing.reclosed,spacing.compact)
      assert.ok([...spacing.compact,...spacing.open,...spacing.reclosed].every(x=>!x.marker && x.rail==='none'))
      assert.ok([...spacing.compact,...spacing.open,...spacing.reclosed].every(x=>Math.abs(x.left-spacing.replyLeft)<1 && Math.abs(x.left-spacing.thinkingLeft)<1),JSON.stringify(spacing))
      assert.deepEqual(spacing.added,[22,22,22,22]);assert.deepEqual(spacing.base,[12,12,12,12])
      console.log("PASS: mounted Chromium buffer -> React -> FlowToken; no completed gradient replay, no history fade")
    }finally{win.destroy()}
  }
  run().then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
}
