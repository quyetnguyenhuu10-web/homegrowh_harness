// Run with Electron, using isolated app and Chromium profiles.
const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const assert = require('node:assert/strict');
app.on('window-all-closed',()=>{});
const apps = ['github','open-file','terminal','browser','codex_gateway','antigravity','native-mcp','camera'];
const selected = process.argv.slice(2);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, description) {
  const deadline=Date.now()+10000;
  while(Date.now()<deadline){if(await check())return;await sleep(50)}
  throw Error(description);
}
async function main() {
  const temp = await mkdtemp(join(tmpdir(), 'hh-renderer-smoke-'));
  app.setPath('userData', join(temp, 'electron'));
  await app.whenReady();
  const repo = join(temp, 'repo'); await mkdir(repo); await writeFile(join(repo,'fixture.txt'),'renderer fixture\n');
  execFileSync('git',['init','-q',repo]);
  execFileSync('git',['-C',repo,'config','core.autocrlf','false']);
  execFileSync('git',['-C',repo,'add','fixture.txt']);
  execFileSync('git',['-C',repo,'-c','user.name=Smoke Fixture','-c','user.email=smoke@example.invalid','commit','-qm','baseline']);
  execFileSync('git',['-C',repo,'branch','fixture-base']);
  await writeFile(join(repo,'fixture.txt'),'renderer fixture\nnew diff line\n');
  assert.match(execFileSync('git',['-C',repo,'diff','--numstat','HEAD'],{encoding:'utf8'}),/1\s+0\s+fixture\.txt/);
  const secondRepo=join(temp,'repo-b');await mkdir(secondRepo);await writeFile(join(secondRepo,'second.txt'),'second repository\n');
  const web=createServer((_req,res)=>{res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><title>Browser fixture</title><h1>Real embedded browsing</h1>')});
  await new Promise(resolve=>web.listen(0,'127.0.0.1',resolve));
  const localWeb='http://127.0.0.1:'+web.address().port+'/';
  const captures=join(__dirname,'..','.local','extension-renderer-smoke');await mkdir(captures,{recursive:true});
  const failures = [];
  try {
    for (const name of apps.filter(name => !selected.length || selected.includes(name))) {
      const profile = join(temp,name); await mkdir(profile);
      const env = {...process.env, ELECTRON_RUN_AS_NODE:'1', HOME:profile, USERPROFILE:profile, APPDATA:profile, LOCALAPPDATA:profile, HH_BROWSER_PROFILE_DIR:join(profile,'browser'), HH_CAMERA_PORT:'0', HH_CAMERA_DEVICE_PORT:'0', HH_CAMERA_DEVICE_BIND:'127.0.0.1', CODEX_GATEWAY_DATA_DIR:join(profile,'codex'), ANTIGRAVITY_GATEWAY_DATA_DIR:join(profile,'antigravity')};
      const child = spawn(process.execPath,[join(__dirname,name,'direct-entry.mjs')],{cwd:temp,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
      const exited = once(child,'exit'); const stderr=[]; child.stderr.on('data',chunk=>stderr.push(chunk));
      const lines = createInterface({input:child.stdout}); let window;
      try {
        const [line] = await Promise.race([once(lines,'line'),exited.then(()=>{throw Error('exited before ready')}),sleep(10000).then(()=>{throw Error('ready timeout')})]);
        const {origin}=JSON.parse(line);
        const response=await fetch(origin+'/open',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repositoryPath:repo})});
        assert.equal(response.status,200,await response.clone().text()); const {url,pageId}=await response.json();
        const invoke=async(path,input)=>{const response=await fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});assert.equal(response.status,200,await response.clone().text());return response.json()};
        window=new BrowserWindow({show:false,width:900,height:650,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,webviewTag:name==='browser',partition:'hh-smoke-'+name}});
        let nested;let popup;
        if(name==='browser'){
          window.webContents.on('did-attach-webview',(_event,guest)=>{nested=guest});
          window.webContents.setWindowOpenHandler(()=>({action:'allow',overrideBrowserWindowOptions:{show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}}}));
          window.webContents.on('did-create-window',created=>{popup=created;nested=created.webContents});
        }
        const errors=[]; window.webContents.on('console-message',(_event,level,message)=>{if(level>=2)errors.push(message)});
        await window.loadURL(url); await sleep(1500);
        const evaluate=script=>window.webContents.executeJavaScript(script);
        const hasText=value=>evaluate(`(()=>{const text=node=>[node.innerText??node.textContent??'',...Array.from(node.querySelectorAll('*')).filter(x=>x.shadowRoot).map(x=>text(x.shadowRoot))].join(' ');return text(document.body).includes(${JSON.stringify(value)})})()`);
        const click=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
        const actions=[];
        if(name==='github'){
          await waitFor(()=>hasText('fixture.txt'),'changed file absent');
          assert(await evaluate(`!!document.querySelector('.github-review-pill') && !!document.querySelector('#hh-panel-tree')`));
          await click('.github-review-pill');await waitFor(()=>evaluate(`!!document.querySelector('.github-review-scope-menu')`),'scope menu did not open');actions.push('original diff controls + file tree + scope menu');
          const summary=await invoke('/overview',{conversationId:null,repositoryPath:repo,pageId});assert.equal(summary.state,'ready');assert(summary.additions>=1);actions.push('real Git overview counts');
          await invoke('/repository/update',{conversationId:'fixture-b',repositoryPath:secondRepo,pageId});await waitFor(()=>hasText('không phải Git repository'),'Git repository switch not rendered');actions.push('repository switch');
          await invoke('/repository/update',{conversationId:'fixture-a',repositoryPath:repo,pageId});await waitFor(()=>hasText('fixture.txt'),'Git restore not rendered');
        }
        if(name==='open-file'){
          await waitFor(()=>hasText('fixture.txt'),'file tree absent');
          await evaluate(`[...document.querySelectorAll('[role=treeitem]')].find(x=>x.textContent.includes('fixture.txt')).click()`);
          await waitFor(()=>hasText('renderer fixture'),'file contents not rendered');
          await click('.of-more');await waitFor(()=>evaluate(`!!document.querySelector('.of-file-menu')`),'file actions missing');actions.push('tree file selection + original file action menu');
          await waitFor(async()=>{const meta=await invoke('/tab/metadata',{pageId});return meta.title==='fixture.txt'&&!!meta.faviconUrl},'file tab metadata missing');actions.push('file title and icon');
          await invoke('/repository/update',{conversationId:'fixture-b',repositoryPath:secondRepo,pageId});await waitFor(()=>hasText('second.txt'),'Open File repo switch not rendered');assert(!(await hasText('fixture.txt')));actions.push('repository switch');
          await invoke('/repository/update',{conversationId:null,repositoryPath:null,pageId});await waitFor(()=>hasText('Chưa chọn repository'),'Open File reset not rendered');
        }
        if(name==='terminal'){
          await waitFor(()=>hasText(repo),'real first PowerShell cwd missing');
          await invoke('/repository/update',{conversationId:'fixture-b',repositoryPath:secondRepo,pageId});await click('.hh-terminal-add');await waitFor(()=>hasText(secondRepo),'new PTY did not adopt new repository cwd');
          assert(await evaluate(`document.querySelectorAll('.hh-terminal-tab').length===2`));await click('[aria-label="Đóng terminal 2"]');await waitFor(()=>evaluate(`document.querySelectorAll('.hh-terminal-tab').length===1`),'PTY tab close failed');await waitFor(()=>hasText(repo),'original PTY cwd not preserved');actions.push('real PTY add/switch/close and cwd isolation');
        }
        if(name==='browser'){
          const style=await evaluate(`(()=>{const x=document.querySelector('.hh-browser-start-input');return x&&{height:getComputedStyle(x).height,radius:getComputedStyle(x).borderRadius}})()`);assert.equal(style.height,'40px');assert.equal(style.radius,'20px');
          await evaluate(`(()=>{const x=document.querySelector('.hh-browser-start-input');x.value=${JSON.stringify(localWeb)};x.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})()`);
          await waitFor(async()=>nested&&!nested.isDestroyed()&&(await nested.executeJavaScript('document.body.innerText')).includes('Real embedded browsing'),'real Browser guest did not navigate');actions.push('original search styling + real HTTP page guest');
        }
        if(name==='codex_gateway'||name==='antigravity'){
          await evaluate(`[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='⋯')?.click()`);await waitFor(()=>hasText('Thêm tài khoản'),'original account menu missing');actions.push('account action menu');
        }
        if(name==='native-mcp'){
          await evaluate(`[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='Làm mới')?.click()`);await waitFor(()=>hasText('Repository'),'Native MCP status refresh missing');actions.push('native status refresh');
        }
        if(name==='camera'){
          assert(await evaluate(`!![...document.querySelectorAll('button')].find(x=>x.textContent.includes('Chụp ảnh'))`));actions.push('camera capture/control panel (device not connected)');
        }
        const snapshot=await window.webContents.executeJavaScript(`({text:document.body.innerText.slice(0,900),children:document.body.children.length,buttons:[...document.querySelectorAll('button')].slice(0,12).map(x=>x.textContent||x.title),root:document.body.firstElementChild?.className})`);
        await writeFile(join(captures,name+'.png'),(await window.webContents.capturePage()).toPNG());
        process.stdout.write(JSON.stringify({name,snapshot,actions,errors})+'\n');
        assert(snapshot.children>0,'empty document');
        if(name==='github') assert(snapshot.text.includes('fixture.txt'), 'repository content missing');
        if(name==='terminal') assert(snapshot.text.includes(repo)||snapshot.text.includes('PowerShell'), 'terminal not rendered');
        if(popup&&!popup.isDestroyed())popup.destroy();
        assert(!errors.some(x=>/Uncaught|ReferenceError|TypeError/.test(x)), 'uncaught renderer failure');
      } catch(error) {
        failures.push(name);
        const snapshot=window&&!window.isDestroyed()?await window.webContents.executeJavaScript(`({text:document.body.innerText.slice(0,1800),markup:document.body.innerHTML.slice(0,2200)})`).catch(()=>null):null;
        if(window&&!window.isDestroyed())await writeFile(join(captures,name+'-failed.png'),(await window.webContents.capturePage()).toPNG()).catch(()=>{});
        process.stdout.write(JSON.stringify({name,error:String(error),snapshot,stderr:Buffer.concat(stderr).toString().slice(-1000)})+'\n');
      }
      finally { if(window&&!window.isDestroyed())window.destroy();lines.close();child.stdin.end(); await Promise.race([exited,sleep(3000)]);if(child.exitCode===null&&child.signalCode===null)child.kill();await exited.catch(()=>{}); }
    }
  } finally { web.closeAllConnections();await new Promise(resolve=>web.close(resolve));await rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100}).catch(()=>{}); }
  process.stdout.write('FAILURES '+JSON.stringify(failures)+'\n'); app.exit(failures.length?1:0);
}
main().catch(error=>{console.error(error);app.exit(1)});
