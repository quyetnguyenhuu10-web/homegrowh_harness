// Isolated real vendor renderer. Desktop supplies projection and named intents;
// the vendor allocates and removes children through a scoped Frontend fixture.
const {app,BrowserWindow}=require('electron');
const {createServer}=require('node:http');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {createInterface}=require('node:readline');
const {mkdtemp,mkdir,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {randomBytes}=require('node:crypto');
const assert=require('node:assert/strict');
app.on('window-all-closed',()=>{});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function wait(check,label){const end=Date.now()+12000;while(Date.now()<end){if(await check())return;await sleep(50)}throw Error(label)}
async function main(){
 const root=await mkdtemp(join(tmpdir(),'hh-vendor-projection-smoke-'));app.setPath('userData',join(root,'electron'));await app.whenReady();
 const repo='D:/vendor-fixture',vendors=['codex-gateway','antigravity'],surfaces=new Map(),unexpected=[],calls=[],grants=vendors.map(()=>randomBytes(32).toString('hex'));
 const frontend=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1'),pageId=req.headers['x-hh-extension-page'];
  const vendor=grants.findIndex(grant=>req.headers.authorization==='Bearer '+grant);
  if(vendor>=0&&req.method==='POST'&&req.url==='/v1/surfaces'){
   assert.match(pageId,/^[a-zA-Z0-9_-]{1,160}$/);
   const chunks=[];for await(const chunk of req)chunks.push(chunk);const input=JSON.parse(Buffer.concat(chunks));assert.deepEqual(Object.keys(input),['conversationId']);
   const result=allocate(input.conversationId,vendor,pageId);calls.push(['POST',vendor,input.conversationId,pageId]);res.writeHead(201,{'Content-Type':'application/json'});return res.end(JSON.stringify(result));
  }
  if(vendor>=0&&req.method==='DELETE'&&/^\/v1\/surfaces\/[a-f0-9]{64}$/.test(req.url)){
   const id=url.pathname.split('/').pop(),row=surfaces.get(id);calls.push(['DELETE',vendor,id,pageId]);if(row?.vendor===vendor&&row.pageId===pageId){surfaces.delete(id);res.writeHead(204)}else res.writeHead(404);return res.end();
  }
  if(url.pathname!=='/favicon.ico')unexpected.push([req.method,req.url]);res.writeHead(404);res.end();
 });await new Promise(resolve=>frontend.listen(0,'127.0.0.1',resolve));const childOrigin='http://127.0.0.1:'+frontend.address().port;
 const documents=createServer((req,res)=>{const url=new URL(req.url,'http://127.0.0.1'),descriptor=surfaces.get(url.searchParams.get('hh_chat_surface'));if(req.method==='GET'&&url.pathname==='/index.html'&&descriptor&&url.searchParams.get('cap')===descriptor.cap){res.writeHead(200,{'Content-Type':'text/html'});return res.end('<!doctype html><title>Child fixture</title><p>Child '+descriptor.conversationId+'</p>')}if(url.pathname!=='/favicon.ico')unexpected.push([req.method,req.url]);res.writeHead(404);res.end()});await new Promise(resolve=>documents.listen(0,'127.0.0.1',resolve));
 const allocate=(conversationId,vendor,pageId)=>{const surfaceId=randomBytes(32).toString('hex'),cap=randomBytes(32).toString('hex');const url='http://127.0.0.1:'+documents.address().port+'/index.html?hh_chat_surface='+surfaceId+'&cap='+cap;surfaces.set(surfaceId,{conversationId,cap,vendor,pageId});return {surfaceId,url,pid:process.pid}};
 try{for(const [i,name]of ['codex_gateway','antigravity'].entries()){
  const profile=join(root,name);await mkdir(profile);const env={...process.env,ELECTRON_RUN_AS_NODE:'1',HOME:profile,USERPROFILE:profile,APPDATA:profile,LOCALAPPDATA:profile,CODEX_GATEWAY_DATA_DIR:join(profile,'codex'),ANTIGRAVITY_GATEWAY_DATA_DIR:join(profile,'antigravity')};
  for(const key of Object.keys(env))if(key.startsWith('HH_VENDOR_CHAT_')||key.startsWith('HH_VENDOR_FRONTEND_'))delete env[key];
  env.HH_VENDOR_FRONTEND_ORIGIN=childOrigin;env.HH_VENDOR_FRONTEND_GRANT=grants[i];
  const child=spawn(process.execPath,[join(__dirname,name,'direct-entry.mjs')],{cwd:root,env,stdio:['pipe','pipe','pipe'],windowsHide:true});const exited=once(child,'exit'),lines=createInterface({input:child.stdout});let window;let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
  try{
   const [line]=await Promise.race([once(lines,'line'),exited.then(()=>{throw Error('Vendor exited before ready: '+stderr)}),sleep(10000).then(()=>{throw Error('Vendor ready deadline')})]);const {origin}=JSON.parse(line);
   const post=async(path,input,status=200)=>{const response=await fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});assert.equal(response.status,status,await response.clone().text());return response.json()};
   const {url,pageId}=await post('/open',{});
   const first='first-'+i,second='second-'+i,created='created-'+i,foreign='foreign-'+i;
   let rows=[{id:first,title:'First chat',repositoryPath:repo,chat_vendor:{extension_id:vendors[i]}},{id:second,title:'Second chat',repositoryPath:repo,chat_vendor:{extension_id:vendors[i]}},{id:foreign,title:'Foreign',repositoryPath:repo,chat_vendor:{extension_id:vendors[1-i]}}];
   const projection=extra=>post('/chat/projection',{pageId,conversations:rows,repositories:[{path:repo,name:'vendor-fixture'}],...extra});
   await post('/chat/embed',{pageId,conversationId:first,url:'https://example.com/'},400);
   const [one,reused]=await Promise.all([post('/chat/embed',{pageId,conversationId:first}),post('/chat/embed',{pageId,conversationId:first})]);
   assert.deepEqual(one,reused);assert.equal(one.embedded,true);assert.equal(surfaces.size,1);
   window=new BrowserWindow({show:false,width:900,height:650,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,partition:'vendor-projection-smoke-'+i}});
   const errors=[],intents=[],tasks=[];let releaseOpen;const holdOpen=new Promise(resolve=>{releaseOpen=resolve});window.webContents.on('console-message',(_event,level,message)=>{if(level>=2)errors.push(message)});
   window.webContents.on('will-navigate',(event,target)=>{
    event.preventDefault();const intent=new URL(target);assert.equal(intent.origin,new URL(url).origin);assert.equal(intent.pathname,new URL('chat/intent',url).pathname);const action=intent.searchParams.get('action');intents.push(action);
    if(action==='open'){const conversationId=intent.searchParams.get('conversationId');assert.ok([first,second].includes(conversationId));tasks.push(holdOpen.then(()=>post('/chat/embed',{pageId,conversationId})))}
    else if(action==='create'){assert.equal(intent.searchParams.get('repositoryPath'),repo);rows.push({id:created,title:'New conversation',repositoryPath:repo,chat_vendor:{extension_id:vendors[i]}});tasks.push(projection({}))}
    else throw Error('Unexpected navigation intent '+action);
   });
   await window.loadURL(url);const js=script=>window.webContents.executeJavaScript(script);
   await wait(()=>js(`!!document.querySelector('.hh-vendor-chat-surface:not([hidden]) iframe:not([hidden])')&&!!document.querySelector('.hh-vendor-pill')`),'Original pill and supplied Chat iframe absent');
   await wait(()=>window.webContents.mainFrame.frames.some(frame=>frame.url===one.url),'Exact child URL did not navigate');
   const frame=window.webContents.mainFrame.frames.find(frame=>frame.url===one.url);assert.equal(await frame.executeJavaScript('document.body.innerText'),'Child '+first);
   await projection({});
   await js(`(()=>{const b=document.querySelector('.hh-vendor-pill__brand');if(b.getAttribute('aria-expanded')!=='true')b.click()})()`);
   await wait(()=>js(`!!document.querySelector('[data-tab-value="accounts"]')&&!!document.querySelector('[data-tab-value="chat:${first}"]')`),'Original pill tab items missing');
   const accountImmediate=await js(`(()=>{const start=performance.now();document.querySelector('[data-tab-value="accounts"]').dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));return {visible:!document.querySelector('.${i?'ag':'cw'}-account-tab').hidden,ms:performance.now()-start}})()`);
   assert.ok(accountImmediate.visible,JSON.stringify(accountImmediate));
   await wait(()=>js(`!!document.querySelector('.${i?'ag':'cw'}-account-tab:not([hidden])')`),'Original account view not visible');
   assert.equal(await js(`document.querySelector('.hh-vendor-chat-surface').hidden`),true);
   await js(`document.querySelector('[data-tab-value="navigation"]').click()`);
   await wait(()=>js(`!!document.querySelector('[data-conversation-id="${second}"]')`),'Original navigation not visible');
   assert.equal(await js(`!!document.querySelector('[data-conversation-id="${foreign}"]')`),false);
   await js(`document.querySelector('[data-node-key^="repo:"]').click()`);
   await wait(()=>js(`!!document.querySelector('[data-conversation-id="${created}"]')`),'Desktop create projection not displayed');
   await js(`document.querySelector('[data-conversation-id="${second}"]').click()`);
   assert.equal(await js(`!document.querySelector('.hh-vendor-chat-loading').hidden`),true,'New chat must paint loading before any backend receipt');
   assert.equal(surfaces.size,1,'New child allocation is still blocked by fixture');
   await js(`document.querySelector('[data-tab-value="accounts"]').dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}))`);
   assert.equal(await js(`!document.querySelector('.${i?'ag':'cw'}-account-tab').hidden`),true,'Accounts must remain usable while Chat spawn is pending');
   releaseOpen();
   await wait(()=>js(`document.querySelectorAll('.hh-vendor-chat-surface iframe').length===2 && !!document.querySelector('[data-tab-value="chat:${second}"]')`),'Second Desktop-supplied tab missing');
   assert.equal(await js(`!document.querySelector('.${i?'ag':'cw'}-account-tab').hidden`),true,'Late receipt stole account focus');
   assert.deepEqual(intents,['create','open']);await Promise.all(tasks);
   const chatImmediate=await js(`(()=>{const start=performance.now();document.querySelector('[data-tab-value="chat:${first}"]').click();const frame=document.querySelector('.hh-vendor-chat-surface iframe:not([hidden])');return {visible:frame?.src===${JSON.stringify(one.url)}&&!document.querySelector('.hh-vendor-chat-surface').hidden,ms:performance.now()-start}})()`);
   assert.ok(chatImmediate.visible,JSON.stringify(chatImmediate));
   await wait(()=>intents.length===3,'Retained tab selection intent missing');await Promise.all(tasks);
   assert.deepEqual(intents,['create','open','open']);
   await post('/chat/detach',{pageId,conversationId:first,surfaceId:'0'.repeat(64)},400);
   await post('/chat/detach',{pageId,conversationId:first});
   await wait(()=>js(`document.querySelectorAll('.hh-vendor-chat-surface iframe').length===1`),'Exact detach failed');
   assert.equal(surfaces.size,1,'Vendor detach must remove its child');
   await post('/close',{pageId});assert.equal(surfaces.size,0,'Page close must remove its remaining child');
   await post('/chat/embed',{pageId,conversationId:first},400);assert.deepEqual(unexpected,[]);
   assert(!errors.some(value=>/Uncaught|ReferenceError|TypeError/.test(value)),errors.join('\n'));
   window.destroy();window=undefined;const eofPage=await post('/open',{});await post('/chat/embed',{pageId:eofPage.pageId,conversationId:first});assert.equal(surfaces.size,1);child.stdin.end();const [code]=await Promise.race([exited,sleep(10000).then(()=>{throw Error('Vendor EOF timeout')})]);assert.equal(code,0,stderr);assert.equal(surfaces.size,0,'EOF must remove children');
   assert.equal(calls.filter(row=>row[0]==='POST'&&row[1]===i&&row[3]===pageId).length,2);assert.equal(calls.filter(row=>row[0]==='DELETE'&&row[1]===i&&row[3]===pageId).length,2);
   assert.equal(calls.filter(row=>row[0]==='POST'&&row[1]===i&&row[3]===eofPage.pageId).length,1);assert.equal(calls.filter(row=>row[0]==='DELETE'&&row[1]===i&&row[3]===eofPage.pageId).length,1);
   process.stdout.write(name+': immediate account '+accountImmediate.ms.toFixed(1)+'ms, retained chat '+chatImmediate.ms.toFixed(1)+'ms (handler only); held allocation feedback, late ACK focus, original UI and lifecycle PASS\n');
  }finally{if(window&&!window.isDestroyed())window.destroy();lines.close();if(child.exitCode===null&&child.signalCode===null)child.kill();await exited.catch(()=>{})}
 }}finally{frontend.closeAllConnections();documents.closeAllConnections();await Promise.all([new Promise(resolve=>frontend.close(resolve)),new Promise(resolve=>documents.close(resolve))]);await rm(root,{recursive:true,force:true,maxRetries:3}).catch(()=>{})}
 app.exit(0);
}
main().catch(cause=>{console.error(cause);app.exit(1)});
