const {app,BrowserWindow}=require('electron');
const {resolve}=require('node:path');
const {writeFileSync}=require('node:fs');
const audit=process.env.HH_UI_SCROLL_AUDIT;
if(!audit)throw Error('Missing isolated scroll fixture directory');
app.setPath('userData',resolve(audit,'profile'));app.disableHardwareAcceleration();
let win;
async function run(){
 await app.whenReady();
 win=new BrowserWindow({show:false,width:1200,height:850,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});
 win.webContents.setFrameRate(60);
 win.webContents.on('console-message',event=>{if(event.level==='error')console.error(event.message)});
 await win.loadFile(resolve(audit,'index.html'));
 for(let i=0;i<200;i++){
  if(await win.webContents.executeJavaScript('window.scrollFixture?.ready && document.querySelectorAll(".transcript-row").length===240'))break;
  await new Promise(done=>setTimeout(done,25));
 }
 if(process.argv.includes('--split-only')){
  console.log(JSON.stringify({splitResizeBottom:await win.webContents.executeJavaScript('window.scrollFixture.verifySplitResizeBottom()')}));
  return undefined;
 }
 console.log(JSON.stringify({beforePaint:await win.webContents.executeJavaScript('window.scrollFixture.verifyBeforePaint()')}));
 console.log(JSON.stringify({pageSetup:await win.webContents.executeJavaScript('window.scrollFixture.verifyPageSetup()')}));
 console.log(JSON.stringify({richPageEdges:await win.webContents.executeJavaScript('window.scrollFixture.verifyRichPageEdges()')}));
 console.log(JSON.stringify({openingBottom:await win.webContents.executeJavaScript('window.scrollFixture.verifyOpeningBottom()')}));
 console.log(JSON.stringify({splitResizeBottom:await win.webContents.executeJavaScript('window.scrollFixture.verifySplitResizeBottom()')}));
 console.log(JSON.stringify({edgePaging:await win.webContents.executeJavaScript('window.scrollFixture.verifyEdgePaging()')}));
 console.log(JSON.stringify({pageTransaction:await win.webContents.executeJavaScript('window.scrollFixture.verifyPageTransactionPhases()')}));
 console.log(JSON.stringify({scrollContinuity:await win.webContents.executeJavaScript('window.scrollFixture.verifyPageScrollContinuity()')}));
 // Zoom is confined to this fixture: at the default Windows scale Chromium
 // quantizes scrollTop in 0.8px increments and cannot express the regression.
 // Zooming makes a sub-half-pixel edge crossing physically representable.
 win.webContents.setZoomFactor(4);
 try {
  console.log(JSON.stringify({fractionalEdgePaging:await win.webContents.executeJavaScript('window.scrollFixture.verifyFractionalEdgePaging()')}));
 } finally {win.webContents.setZoomFactor(1)}
 console.log(JSON.stringify({nestedBoundaryPaging:await win.webContents.executeJavaScript('window.scrollFixture.verifyNestedBoundaryPaging()')}));
 console.log(JSON.stringify({sendAnchor:await win.webContents.executeJavaScript('window.scrollFixture.verifySendAnchor()')}));
 console.log(JSON.stringify({toolGroupFrames:await win.webContents.executeJavaScript('window.scrollFixture.verifyToolGroupViewportFrames()')}));
 if(process.argv.includes('--opening-only'))return undefined;
 await win.webContents.executeJavaScript(`(()=>{
  const stats=window.scrollReads={rect:0,rootRect:0,height:0,offsetTop:0,clientRects:0,scrollHeight:0,clientHeight:0,scrollWrites:0};
  const rect=Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect=function(){if(this.classList.contains('transcript-row'))stats.rect++;
   if(this.classList.contains('chat-transcript')||this.classList.contains('transcript-inner'))stats.rootRect++;return rect.call(this)};
  const client=Element.prototype.getClientRects;
  Element.prototype.getClientRects=function(){if(this.classList.contains('transcript-row'))stats.clientRects++;return client.call(this)};
  const height=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'offsetHeight');
  Object.defineProperty(HTMLElement.prototype,'offsetHeight',{...height,get(){if(this.classList.contains('transcript-row'))stats.height++;return height.get.call(this)}});
  const top=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'offsetTop');
  Object.defineProperty(HTMLElement.prototype,'offsetTop',{...top,get(){if(this.classList.contains('transcript-row'))stats.offsetTop++;return top.get.call(this)}});
  for(const property of ['scrollHeight','clientHeight']){
   const prototype=[Element.prototype,HTMLElement.prototype].find(type=>Object.getOwnPropertyDescriptor(type,property));
   const descriptor=Object.getOwnPropertyDescriptor(prototype,property);
   Object.defineProperty(prototype,property,{...descriptor,get(){if(this.classList?.contains('chat-transcript'))stats[property]++;return descriptor.get.call(this)}});
  }
  const scrollTop=Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
  Object.defineProperty(Element.prototype,'scrollTop',{...scrollTop,set(value){if(this.classList?.contains('chat-transcript'))stats.scrollWrites++;scrollTop.set.call(this,value)}});
  window.originalReply=document.querySelector('[data-row-id="live-reply"]');
  const observers=new Map();
  const observe=ResizeObserver.prototype.observe,unobserve=ResizeObserver.prototype.unobserve,disconnect=ResizeObserver.prototype.disconnect;
  ResizeObserver.prototype.observe=function(node,options){let nodes=observers.get(this);if(!nodes){nodes=new Set();observers.set(this,nodes)}nodes.add(node);return observe.call(this,node,options)};
  ResizeObserver.prototype.unobserve=function(node){observers.get(this)?.delete(node);return unobserve.call(this,node)};
  ResizeObserver.prototype.disconnect=function(){observers.delete(this);return disconnect.call(this)};
  window.scrollObserverCount=()=>[...observers.values()].reduce((count,nodes)=>count+nodes.size,0);
 })()`);
 win.webContents.debugger.attach('1.3');await win.webContents.debugger.sendCommand('Performance.enable');
 const metrics=async()=>Object.fromEntries((await win.webContents.debugger.sendCommand('Performance.getMetrics')).metrics.map(item=>[item.name,item.value]));
 const results=[];
 for(const manual of [false,true]){
  await win.webContents.executeJavaScript('for(const key of Object.keys(window.scrollReads))window.scrollReads[key]=0');
  const before=await metrics();
  if(process.argv.includes('--profile')){await win.webContents.debugger.sendCommand('Profiler.enable');await win.webContents.debugger.sendCommand('Profiler.start')}
  const frames=await win.webContents.executeJavaScript(`window.scrollFixture.run(${manual})`);
  if(process.argv.includes('--profile')){const profile=await win.webContents.debugger.sendCommand('Profiler.stop');writeFileSync(resolve(audit,`cpu-${manual}.json`),JSON.stringify(profile.profile))}
  const after=await metrics();
  const reads=await win.webContents.executeJavaScript('({...window.scrollReads,sameReply:window.originalReply===document.querySelector(\'[data-row-id="live-reply"]\')})');
  const result={manual,...frames,...reads};
  for(const key of ['LayoutCount','LayoutDuration','RecalcStyleCount','RecalcStyleDuration','ScriptDuration','TaskDuration'])result[key]=after[key]-before[key];
  if(!reads.sameReply)throw Error('Streaming remounted the reply row');
  if(frames.snapshots>frames.ticks+5)throw Error('Every token is still publishing a React snapshot: '+JSON.stringify(frames));
  if(reads.rect||reads.height||reads.offsetTop||reads.clientRects)throw Error('Streaming/scroll still measures rows synchronously: '+JSON.stringify(result));
  if(reads.rootRect>4)throw Error('Viewport coordinates are still read on the scroll path: '+JSON.stringify(result));
  results.push(result);
 }
 writeFileSync(resolve(audit,'metrics.json'),JSON.stringify(results,null,2));
 console.log(JSON.stringify(results));
 await win.webContents.executeJavaScript(`new Promise(done=>{
  const n=document.querySelector('.chat-transcript');n.scrollTop=n.scrollHeight*.4;n.dispatchEvent(new Event('scroll'));
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
   const top=n.getBoundingClientRect().top;
   window.resizeAnchor=[...n.querySelectorAll('.transcript-row:not(.transcript-row--user)')].find(row=>row.getBoundingClientRect().bottom>top);
   window.resizeOffset=window.resizeAnchor.getBoundingClientRect().top-top;done(true);
  }));
 })`);
 for(const [width,height] of [[860,690],[1200,850]]){
  win.setContentSize(width,height);
  for(let i=0;i<100;i++){
   if(await win.webContents.executeJavaScript(`innerWidth===${width}&&innerHeight===${height}`))break;
   await new Promise(done=>setTimeout(done,20));
  }
  await win.webContents.executeJavaScript('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
  const preserved=await win.webContents.executeJavaScript("Math.abs(window.resizeAnchor.getBoundingClientRect().top-document.querySelector('.chat-transcript').getBoundingClientRect().top-window.resizeOffset)<=2");
  if(!preserved)throw Error('Viewport resize moved the measured anchor');
 }
 console.log(JSON.stringify({resizeAnchor:true}));
 console.log(JSON.stringify({contracts:await win.webContents.executeJavaScript('window.scrollFixture.verify()')}));
 const inputs=[];
 for(const streaming of [false,true]){
  const point=await win.webContents.executeJavaScript(`window.scrollFixture.beginInput(${streaming})`);
  await win.webContents.executeJavaScript('for(const key of Object.keys(window.scrollReads))window.scrollReads[key]=0');
  const before=await metrics();
  if(process.argv.includes('--profile'))await win.webContents.debugger.sendCommand('Profiler.start');
  for(let tick=0;tick<72;tick++){
   await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY:Math.floor(tick/18)%2===0?36:-36});
   await new Promise(done=>setTimeout(done,16));
  }
  const frames=await win.webContents.executeJavaScript('window.scrollFixture.endInput()');
  if(process.argv.includes('--profile')){const profile=await win.webContents.debugger.sendCommand('Profiler.stop');writeFileSync(resolve(audit,`cpu-input-${streaming}.json`),JSON.stringify(profile.profile))}
  const after=await metrics();
  const reads=await win.webContents.executeJavaScript('({...window.scrollReads})');
  const result={streaming,...frames,...reads};
  for(const key of ['LayoutCount','LayoutDuration','RecalcStyleCount','RecalcStyleDuration','ScriptDuration','TaskDuration'])result[key]=after[key]-before[key];
  inputs.push(result);
 }
 writeFileSync(resolve(audit,'input-metrics.json'),JSON.stringify(inputs,null,2));
 console.log(JSON.stringify({nativeWheel:inputs}));
 for(const result of inputs){
  if(result.travel<150)throw Error('Native wheel input did not scroll the short conversation: '+JSON.stringify(result));
  if(!result.streaming&&(result.scrollHeight||result.clientHeight))throw Error('Idle wheel/scroll still reads layout dimensions: '+JSON.stringify(result));
  if(!result.streaming&&result.snapshots)throw Error('Idle scroll published transcript snapshots: '+JSON.stringify(result));
  // Detented mouse wheels now advance through rAF frames; one write per wheel
  // tick would regress to row-sized jumps. Bound animation work without
  // requiring that every frame moves when already at a physical page edge.
  if(result.scrollWrites<1||result.scrollWrites>200)throw Error('Wheel interpolation used an unbounded number of scroll writes: '+JSON.stringify(result));
  if(result.streaming&&(result.scrollHeight>result.snapshots+4||result.clientHeight>result.snapshots+4))throw Error('Viewport dimensions were measured more than once per streamed commit: '+JSON.stringify(result));
 }
 return undefined;
}
run().catch(error=>{console.error(error);process.exitCode=1}).finally(()=>{win?.destroy();app.exit(process.exitCode||0)});
