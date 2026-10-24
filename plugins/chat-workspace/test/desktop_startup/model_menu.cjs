const {app,BrowserWindow}=require('electron');
const {resolve}=require('node:path');
const {writeFileSync}=require('node:fs');
const audit=process.env.HH_UI_STARTUP_AUDIT;
if(!audit)throw Error('Missing isolated model-menu fixture directory');
app.setPath('userData',resolve(audit,'profile'));app.disableHardwareAcceleration();
let win;
const until=async expression=>{
 const deadline=Date.now()+15000;
 while(Date.now()<deadline){if(await win.webContents.executeJavaScript(expression))return;await new Promise(done=>setTimeout(done,25))}
 const state=await win.webContents.executeJavaScript("({body:document.body.innerText.slice(-1400),flags:{...document.documentElement.dataset}})");
 throw Error('Model menu assertion timed out: '+expression+' '+JSON.stringify(state));
};
const firstFrame=()=>win.webContents.executeJavaScript(`new Promise(done=>{
 const start=performance.now();
 document.addEventListener('click',()=>requestAnimationFrame(()=>{
  const menu=document.querySelector('.model-dropup');const bounds=menu.getBoundingClientRect();
  done({elapsed:performance.now()-start,visible:!menu.hidden&&bounds.height>0,skeleton:!!menu.querySelector('.model-dropup__skeleton'),
   choices:menu.querySelectorAll('.model-dropup__option').length,width:bounds.width,height:bounds.height,
   inViewport:bounds.top>=0&&bounds.left>=0&&bounds.bottom<=innerHeight&&bounds.right<=innerWidth});
 }),{capture:true,once:true});
 document.querySelector('.chat-composer__model').click();
})`);
const requireSkeleton=frame=>{
 if(!frame.visible||!frame.skeleton||frame.choices!==0||!frame.inViewport)throw Error('First frame did not paint the menu skeleton: '+JSON.stringify(frame));
};
const control=id=>win.webContents.executeJavaScript(`document.querySelector('[data-fixture="${id}"]').click()`);
const escape=()=>win.webContents.executeJavaScript("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
app.whenReady().then(async()=>{
 win=new BrowserWindow({show:false,width:980,height:780,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});
 win.webContents.on('console-message',details=>{if(details.level==='error')console.error(details.message)});
 win.webContents.setFrameRate(60);
 await win.loadFile(resolve(audit,'index.html'));
 await until("document.documentElement.dataset.fixtureReady==='true' && !!document.querySelector('.chat-composer__model')");
 const first=await firstFrame();requireSkeleton(first);
 await win.webContents.executeJavaScript("window.__menu=document.querySelector('.model-dropup');window.__input=document.querySelector('textarea')");
 // Readiness stays caller-owned after the UI has had time to paint its shell.
 await new Promise(done=>setTimeout(done,120));
 await until("!!document.querySelector('.model-dropup:not([hidden]) .model-dropup__skeleton')");
 win.webContents.invalidate();
 writeFileSync(resolve(audit,'model-menu-skeleton.png'),(await win.webContents.capturePage()).toPNG());
 await control('catalog');
 await until("document.querySelectorAll('.model-dropup__option').length===1200 && document.querySelectorAll('.model-dropup__reasoning-node').length===3");
 const after=await win.webContents.executeJavaScript(`(()=>{
  const menu=document.querySelector('.model-dropup'),r=menu.getBoundingClientRect();
  return{sameMenu:menu===window.__menu,sameInput:window.__input===document.querySelector('textarea'),width:r.width,height:r.height};
 })()`);
 if(!after.sameMenu||!after.sameInput||after.width!==first.width||after.height!==first.height)throw Error('Late data replaced or moved the menu: '+JSON.stringify(after));
 await escape();await until("document.querySelector('.model-dropup').hidden");
 const reopened=await firstFrame();requireSkeleton(reopened);
 await until("document.querySelectorAll('.model-dropup__option').length===1200");
 // A refresh with an existing nonempty catalog still respects explicit loading.
 await control('pending');await until("!!document.querySelector('.model-dropup__skeleton')");
 await escape();await until("document.querySelector('.model-dropup').hidden");
 // Close before the deferred content callback and make late data arrive afterwards.
 const cancelled=await win.webContents.executeJavaScript(`new Promise(done=>{
  const button=document.querySelector('.chat-composer__model');button.click();
  requestAnimationFrame(()=>{document.querySelector('.model-dropup').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));done(true)});
 })`);
 if(!cancelled)throw Error('Pending menu cancellation failed');
 await control('ready');await until("document.querySelector('.model-dropup').hidden && document.activeElement===document.querySelector('.chat-composer__model')");
 await control('empty');
 const empty=await firstFrame();requireSkeleton(empty);
 await until("!!document.querySelector('.model-dropup__empty') && !document.querySelector('.model-dropup__skeleton')");
 await escape();await until("document.querySelector('.model-dropup').hidden");
 // Outside click remains usable while the caller has not supplied any catalog.
 await control('pending');await firstFrame();
 await win.webContents.executeJavaScript("document.querySelector('textarea').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
 await until("document.querySelector('.model-dropup').hidden");
 console.log(JSON.stringify({firstFrame:first,reopenedFrame:reopened,lateCatalog:true,sameMenu:true,sameInput:true,
  stableGeometry:true,loadedEmpty:true,escapeWhilePending:true,outsideWhilePending:true,noLateReopen:true}));
 return undefined;
}).catch(error=>{console.error(error);process.exitCode=1}).finally(()=>{win?.destroy();app.exit(process.exitCode||0)});
