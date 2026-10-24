const {app,BrowserWindow,ipcMain}=require('electron');
const {createServer}=require('node:http');
const {randomBytes}=require('node:crypto');
const {resolve,basename,sep,extname}=require('node:path');
const {readFileSync,writeFileSync,mkdirSync}=require('node:fs');
const root=resolve(__dirname,'../../../..'),assets=resolve(root,'plugins/chat-workspace/dist/desktop');
const audit=process.env.HH_UI_STARTUP_AUDIT;
if(!audit)throw Error('Missing isolated startup fixture directory');
mkdirSync(audit,{recursive:true});app.disableHardwareAcceleration();app.setPath('userData',resolve(audit,'profile'));
const gate=()=>{let release;const promise=new Promise(done=>{release=done});return{promise,release}};
const runtime=gate(),navigation=gate(),chat=gate(),bootstrap=gate(),history=gate();
const navigationRequestedState={value:false},runtimeRequestedState={value:false},chatRequestedState={value:false};
let bootstrapRequested=false,openRequest=null,server,workspaceUrl,win;
const apiMethods=[];
const oldViewport=process.argv.includes('--old-viewport');
const failedChunk=process.argv.includes('--fail-chat');
const failedWorkspace=process.argv.includes('--fail-workspace');
const sockets=new Set(),pendingEvents=[];
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8',
 '.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.json':'application/json; charset=utf-8'};
const basePath=`/${randomBytes(12).toString('hex')}/`;
const json=(res,value,status=200)=>{const body=JSON.stringify(value);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(body)};
const result=(value,error=null)=>({value,error});
const emit=event=>{if(!sockets.size){pendingEvents.push(event);return}const body=`data: ${JSON.stringify(event)}\n\n`;for(const socket of sockets){if(!socket.write(body)){socket.end();sockets.delete(socket)}}};
const readBody=async request=>{const chunks=[];let length=0;for await(const chunk of request){length+=chunk.length;if(length>16*1024*1024)throw Error('Fixture request exceeds 16 MiB');chunks.push(chunk)}return Buffer.concat(chunks).toString('utf8')};
const requestApi=async request=>{
 if(request.method==='bootstrap'){bootstrapRequested=true;await bootstrap.promise;return{conversations:[{id:'one',title:'Saved chat',repositoryPath:'D:/fixture'}],selectedId:'one',
   models:[{model_id:'a',name:'Model A',provider:'fixture',context_limit:8192,reasoning_efforts:[]},{model_id:'b',name:'Model B',provider:'fixture',context_limit:8192,reasoning_efforts:[]}],
   accessOptions:[{id:'none',filesystem_access:'read_write',network_access:'none'}],activeModelId:'a',activeSends:[]}}
 if(request.method==='open'){openRequest=request;await history.promise;return{model_id:'b'}}
 if(request.method==='get_access')return'none';
 if(request.method==='page'){emit({type:'render',conversationId:request.conversationId,viewId:request.viewId,change:{type:'batch',mutations:[],direction:request.page.direction,
   response:{requestId:request.page.requestId,hasMore:false,hasOlder:false,hasNewer:false}}});return true}
 if(request.method==='mcp_list')return{revision:0,servers:[]};
 return true;
};
const startServer=()=>new Promise((done,fail)=>{
 server=createServer(async(request,response)=>{
  try{
   const url=new URL(request.url||'/',`http://${request.headers.host||'127.0.0.1'}`);
   if(!url.pathname.startsWith(basePath)){response.writeHead(404).end();return}
   const endpoint=url.pathname.slice(basePath.length);
   if(endpoint==='events'&&request.method==='GET'){
    response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','Connection':'keep-alive'});
    response.write(': startup fixture event stream\n\n');sockets.add(response);for(const event of pendingEvents.splice(0)){response.write(`data: ${JSON.stringify(event)}\n\n`)}request.once('close',()=>sockets.delete(response));return;
   }
   if(endpoint==='api'&&request.method==='POST'){
    const payload=JSON.parse(await readBody(request));
    if(!payload||typeof payload!=='object'||!payload.request)throw Error('Invalid fixture API request');
    apiMethods.push(payload.request.method);
    try{json(response,result(await requestApi(payload.request)));}catch(cause){json(response,result(null,{source:'fixture',operation:String(payload.request.method||'api'),type:'dependency_error',message:String(cause),data:[],causes:[]}))}
    return;
   }
   if(request.method!=='GET'||!endpoint||endpoint.includes('\\0')){response.writeHead(404).end();return}
   const filename=resolve(assets,endpoint);
   if(!filename.startsWith(assets+sep)){response.writeHead(404).end();return}
   if(endpoint==='runtime.public.js'){runtimeRequestedState.value=true;await runtime.promise;if(failedWorkspace){response.writeHead(503).end();return}}
   if(basename(filename).startsWith('split_layout.public-')&&filename.endsWith('.js')){navigationRequestedState.value=true;await navigation.promise}
   if(basename(filename).startsWith('container.public-')&&filename.endsWith('.js')){chatRequestedState.value=true;await chat.promise;if(failedChunk){response.writeHead(503).end();return}}
   response.writeHead(200,{'Content-Type':mime[extname(filename)]||'application/octet-stream','Cache-Control':'no-store'});response.end(readFileSync(filename));
  }catch(cause){if(!response.headersSent)response.writeHead(500,{'Content-Type':'text/plain'});response.end(String(cause))}
 });
 server.once('error',fail);server.listen(0,'127.0.0.1',()=>{const address=server.address();if(!address||typeof address!=='object')return fail(Error('Fixture server has no address'));workspaceUrl=`http://127.0.0.1:${address.port}${basePath}index.html`;done()});
});
const closeServer=async()=>{for(const socket of sockets)socket.end();sockets.clear();if(!server)return;server.closeAllConnections();await new Promise(done=>server.close(()=>done()))};
const until=async expression=>{
 const deadline=Date.now()+15000;
 while(Date.now()<deadline){if(await win.webContents.executeJavaScript(expression))return;await new Promise(done=>setTimeout(done,30))}
 const state=await win.webContents.executeJavaScript("({body:document.body.innerText.slice(-2600),flags:{...document.documentElement.dataset}})");
 throw Error('Startup assertion timed out: '+expression+' '+JSON.stringify(state));
};
const waitForState=async (predicate,label)=>{
 const deadline=Date.now()+15000;
 while(Date.now()<deadline){if(predicate())return;await new Promise(done=>setTimeout(done,20))}
 throw Error('Startup state timed out: '+label+' '+JSON.stringify({bootstrapRequested,navigationRequested:navigationRequestedState.value,chatRequested:chatRequestedState.value,apiMethods}));
};
const viewport=async stage=>{
 const bounds=await win.webContents.executeJavaScript(`(()=>{const r=document.querySelector('#root').getBoundingClientRect();const c=(document.querySelector('#root .composer-area')||document.querySelector('#root .hh-composer-skeleton'))?.getBoundingClientRect();return{top:r.top,bottom:r.bottom,height:innerHeight,composerBottom:c?.bottom};})()`);
 if(Math.abs(bounds.top-32)>1||Math.abs(bounds.bottom-bounds.height)>1||bounds.composerBottom>bounds.height+1)throw Error('viewport clipping: '+JSON.stringify({stage,...bounds}));
 return bounds;
};
app.whenReady().then(async()=>{
 await startServer();
 ipcMain.handle('desktop:workspace-entry',()=>result({pluginId:'chat-workspace',url:workspaceUrl,embeddedScript:'embedded.js',embeddedStyle:'embedded.css'}));
 ipcMain.handle('desktop:extension-command',async(_event,request)=>request?.method==='list'?result([]):result([]));
 ipcMain.handle('desktop:choose-repository',()=>null);
 ipcMain.handle('desktop:copy-text',()=>result(true));
 win=new BrowserWindow({show:false,width:1320,height:860,webPreferences:{preload:resolve(audit,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});
 win.webContents.on('console-message',details=>{if(details.level==='error')console.error('STARTUP_RENDERER_ERROR',details.message)});
 win.webContents.setFrameRate(20);
 await win.loadURL(workspaceUrl);
 await until("!!document.querySelector('.hh-chat-workspace-boot')");
 await new Promise(done=>setTimeout(done,80));
 const early=await win.webContents.executeJavaScript("document.documentElement.dataset.desktopShellReady==='true' || !!document.querySelector('#root .hh-chat-layout')");
 if(early)throw Error('Workspace runtime mounted before the first embedded boot frame');
 if(oldViewport)await win.webContents.insertCSS('body > #root { height:100% !important; }');
 const first=await viewport('before backend/modules');
 if(bootstrapRequested||navigationRequestedState.value||chatRequestedState.value){
  const inspection=await win.webContents.executeJavaScript("JSON.stringify({links:[...document.querySelectorAll('link')].map(x=>x.href),scripts:[...document.querySelectorAll('script')].map(x=>x.src),boot:!!document.querySelector('.hh-chat-workspace-boot'),flags:{...document.documentElement.dataset}})");
  throw Error('Workspace did not defer runtime/data regions '+inspection);
 }
 writeFileSync(resolve(audit,'skeleton.png'),(await win.webContents.capturePage()).toPNG());
 runtime.release();
 if(failedWorkspace){
  await until("document.querySelector('.hh-chat-workspace-boot[role=alert]')");
  const raw=await win.webContents.executeJavaScript("document.querySelector('.hh-chat-workspace-boot')?.textContent");
  const issue=JSON.parse(raw);if(issue.source!=='chat_workspace'||!Array.isArray(issue.data)||!Array.isArray(issue.causes))throw Error('Workspace adapter failure lost its error contract');
  console.log(JSON.stringify({workspaceFailure:true,preservedError:true}));return undefined;
 }
 await until("document.documentElement.dataset.desktopShellReady==='true' && !!document.querySelector('#root .hh-chat-skeleton')");
 await waitForState(()=>bootstrapRequested&&navigationRequestedState.value,'bootstrap and navigation requests');
 if(!bootstrapRequested||!navigationRequestedState.value||chatRequestedState.value){
  const inspection=await win.webContents.executeJavaScript("JSON.stringify({boot:!!document.querySelector('.hh-chat-workspace-boot'),skeleton:!!document.querySelector('#root .hh-chat-skeleton'),layout:!!document.querySelector('#root .hh-chat-layout'),desktop:typeof window.desktop,request:typeof window.desktop?.request,subscribe:typeof window.desktop?.subscribe,links:[...document.querySelectorAll('link')].map(x=>x.href),flags:{...document.documentElement.dataset}})");
  throw Error('Startup did not defer the independent regions '+JSON.stringify({bootstrapRequested,navigationRequested:navigationRequestedState.value,chatRequested:chatRequestedState.value,apiMethods,inspection}));
 }
 navigation.release();
 await until("!!document.querySelector('#root .hh-chat-layout') && !!document.querySelector('#root .hh-navigation-skeleton')");
 await viewport('navigation module');
 bootstrap.release();
 await until("document.querySelector('.left-panel')?.textContent.includes('Saved chat')");
 const deadline=Date.now()+15000;while(Date.now()<deadline){if(chatRequestedState.value&&openRequest)break;await new Promise(done=>setTimeout(done,30))}
 if(!chatRequestedState.value||!openRequest)throw Error('Chat/history were not requested after catalog');
 await until("!!document.querySelector('#root .hh-chat-skeleton')");
 await viewport('catalog ready/chat chunk pending');
 chat.release();
 if(failedChunk){
  await until("!!document.querySelector('.hh-loading-error[role=alert]')");
  const failure=await win.webContents.executeJavaScript("({raw:document.querySelector('.hh-loading-error pre')?.textContent||document.querySelector('.hh-loading-error')?.textContent,nav:!!document.querySelector('.left-panel'),ready:document.documentElement.dataset.desktopReady})");
  const error=JSON.parse(failure.raw);if(!failure.nav||failure.ready==='true'||!Array.isArray(error.data)||!Array.isArray(error.causes)||!error.source)throw Error('Lazy module failure lost its error or neighboring navigation');
  console.log(JSON.stringify({chunkFailure:true,preservedError:true,navigation:true}));return undefined;
 }
 await until("!!document.querySelector('.hh-chat-container') && !!document.querySelector('#root .hh-transcript-skeleton') && !!document.querySelector('.composer-area .hh-composer-skeleton')");
 await viewport('chat mounted/history+model pending');
 await win.webContents.executeJavaScript("window.__startupNavigation=document.querySelector('.left-panel')");
 const row={type:'user',id:'saved-row',inputId:'saved-row',content:'Restored immediately before open finishes'};
 emit({type:'render',conversationId:'one',viewId:openRequest.viewId,change:{type:'append',items:[row]}});
 await until("document.querySelector('[data-row-id=\\\"saved-row\\\"]')?.textContent.includes('Restored immediately') && !document.querySelector('#root .hh-transcript-skeleton')");
 await win.webContents.executeJavaScript("window.__startupRow=document.querySelector('[data-row-id=\\\"saved-row\\\"]')");
 history.release();
 await until("document.documentElement.dataset.desktopReady==='true' && !document.querySelector('.composer-area .hh-composer-skeleton') && document.querySelector('.chat-composer__model')?.textContent.includes('Model B')");
 emit({type:'render',conversationId:'one',viewId:openRequest.viewId,change:{type:'append',items:[row]}});
 const stable=await win.webContents.executeJavaScript("window.__startupRow===document.querySelector('[data-row-id=\\\"saved-row\\\"]') && window.__startupNavigation===document.querySelector('.left-panel')");
 if(!stable)throw Error('Lazy readiness replaced an existing row/navigation');
 await viewport('ready');
 await win.webContents.executeJavaScript(`new Promise(done=>{const old=[...document.querySelectorAll('link[rel=stylesheet]')].find(n=>n.href.includes('container.public-'));if(!old)return done(false);const link=old.cloneNode();link.onload=()=>done(true);link.onerror=()=>done(false);document.head.append(link)})`);
 await viewport('late stylesheet');
 win.setContentSize(940,640);await until('innerWidth===940 && innerHeight===640');
 const resized=await viewport('resized');await new Promise(done=>setTimeout(done,200));win.webContents.invalidate();await new Promise(done=>setTimeout(done,150));
 writeFileSync(resolve(audit,'ready.png'),(await win.webContents.capturePage()).toPNG());
 console.log(JSON.stringify({skeletonBeforeBackend:true,independentChunks:true,historyBeforeOpenReply:true,stableRows:true,restoredModel:true,viewport:true,first,resized}));
 return undefined;
}).catch(error=>{
 if(oldViewport&&String(error).includes('viewport clipping:'))console.log(JSON.stringify({oldViewportRejected:true,error:error.message}));
 else{console.error(error);process.exitCode=1}
}).finally(async()=>{
 runtime.release();navigation.release();chat.release();bootstrap.release();history.release();
 win?.destroy();await closeServer();app.exit(process.exitCode||0);
});
