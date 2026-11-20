/** Browser integration: a real floating React island and both real vendor bundles. */
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {createServer} = require('node:http');
const {readFileSync, mkdirSync, writeFileSync} = require('node:fs');
const {resolve} = require('node:path');

const repo = resolve(__dirname, '../../..');
const root = resolve(__dirname, '..');
if (!process.versions.electron) {
  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = require(resolve(repo, 'host/desktop/node_modules/electron'));
  const result = spawnSync(electron, [__filename], {
    cwd: repo, env, windowsHide: true, stdio: 'inherit', timeout: 45000,
  });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const {app, BrowserWindow} = require('electron');
app.disableHardwareAcceleration();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(win, predicate, message) {
  for (let i = 0; i < 90; i++) {
    const result = await win.webContents.executeJavaScript(predicate);
    if (result) return result;
    await pause(40);
  }
  throw Error(message);
}
async function physicalClick(win, selector) {
  const point=await win.webContents.executeJavaScript(`(()=>{
    const target=document.querySelector(${JSON.stringify(selector)});
    if(!target) return null;
    const rect=target.getBoundingClientRect();
    return {x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)};
  })()`);
  assert.ok(point, 'Missing physical click target '+selector);
  win.webContents.sendInputEvent({type:'mouseMove',...point});
  win.webContents.sendInputEvent({type:'mouseDown',...point,button:'left',clickCount:1});
  win.webContents.sendInputEvent({type:'mouseUp',...point,button:'left'});
}
async function run() {
  const code = readFileSync(resolve(root, 'dist/vendor-tabs.js'));
  const css = readFileSync(resolve(root, 'dist/vendor-tabs.css'));
  const vendors = {
    codex: {
      script: readFileSync(resolve(repo, 'plugins/codex_gateway/dist/embedded.js')),
      styles: readFileSync(resolve(repo, 'plugins/codex_gateway/dist/embedded.css')),
      prefix: 'cw', id: 'codex-gateway',
    },
    antigravity: {
      script: readFileSync(resolve(repo, 'plugins/antigravity/dist/embedded.js')),
      styles: readFileSync(resolve(repo, 'plugins/antigravity/dist/embedded.css')),
      prefix: 'ag', id: 'antigravity',
    },
  };
  const island = `<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/vendor-tabs.css"></head>
  <body style="margin:0;background:#171717">
    <div id="tabs" style="position:relative;width:420px;height:480px"></div>
    <script src="/vendor-tabs.js"></script><script>
      window.selections=[];
      window.tabUI=window.hhVendorAstryxTabList.mount(document.getElementById('tabs'),{
        value:'chat',label:'Codex vendor controls',extensionId:'codex-gateway',
        onChange:value=>window.selections.push(value)
      });
    </script></body></html>`;
  const vendorPage = vendor => `<!DOCTYPE html><html><head><meta charset="utf-8">
    <link rel="stylesheet" href="/${vendor}.css"></head>
    <body style="margin:0;background:#171717">
      <div id="vendor-outlet" style="position:relative;width:450px;height:530px"></div>
      <script>
        window.panels=[];
        window.hostViewRegistry={register(value){window.extensionEntry=value},
          registerBuffer(id,cb){return()=>{}},openExternalUrl(){return Promise.resolve()}};
        window.fetch=async()=>new Response(JSON.stringify({value:{
          accounts:[],activeAccountId:null,running:true,verified:true},error:null}),{
            status:200,headers:{'content-type':'application/json'}});
      </script><script src="/${vendor}.js"></script>
      <script>
        window.api={initialConversationId:undefined,
          setPresentation(value){window.panels.push(value)},list:async()=>[],query:async()=>[],
          repositories:async()=>[],getTitle:async()=>'',subscribeTitles:()=>()=>{},
          open:async()=>{},close:async()=>{},create:async()=>({conversationId:'new'})};
        window.disposeVendor=window.extensionEntry.mount({
          runtimeId:'vendor-outlet',assetBase:'/panel/',conversations:window.api});
      </script></body></html>`;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const key = url.pathname.split('/')[1].replace(/\.(?:css|js)$/, '');
    const vendor = vendors[key];
    const resource = url.pathname === '/vendor-tabs.js' ? code
      : url.pathname === '/vendor-tabs.css' ? css
      : vendor && url.pathname.endsWith('.js') ? vendor.script
      : vendor && url.pathname.endsWith('.css') ? vendor.styles
      : vendor && url.pathname === '/' + key ? Buffer.from(vendorPage(key))
      : Buffer.from(island);
    response.writeHead(200, {'content-type':url.pathname.endsWith('.js')
      ? 'text/javascript' : url.pathname.endsWith('.css')
        ? 'text/css' : 'text/html; charset=utf-8'});
    response.end(resource);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await app.whenReady();
  const win = new BrowserWindow({show:false,width:800,height:620,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});
  try {
    const base='http://127.0.0.1:'+server.address().port;
    await win.loadURL(base);
    await until(win, `!!document.querySelector('.hh-vendor-pill[data-expanded="false"]')`,
      'The standalone floating pill did not mount');
    const first=await win.webContents.executeJavaScript(`({
      collapsed:document.querySelector('.hh-vendor-pill').dataset.expanded,
      tabCount:document.querySelectorAll('[role="tab"]').length,
      brand:document.querySelector('.hh-vendor-pill__brand').getAttribute('aria-label'),
      icon:document.querySelector('.hh-vendor-pill__brand .hh-vendor-pill__vector > svg')?.outerHTML
    })`);
    assert.equal(first.collapsed,'false');
    assert.equal(first.tabCount,0);
    assert.ok(first.brand.includes('Mở rộng'));
    assert.ok(first.icon.includes('<svg'), 'Codex brand must be a real SVG: '+first.icon);
    // The source state must survive the case where Host missed the one-shot
    // CustomEvent because its native guest/outlet was not ready yet.
    const saved=await until(win,`(()=>{
      const json=document.querySelector('.hh-vendor-pill-surface')?.dataset.hhVendorPillState;
      return json?JSON.parse(json):null;
    })()`,'The island did not persist a recoverable DOM snapshot');
    assert.equal(saved.extensionId,'codex-gateway');
    assert.equal(saved.expanded,false);
    assert.equal(saved.value,'chat');
    assert.equal(typeof saved.tabIcons.navigation,'string');
    assert.ok(saved.brandIcon.startsWith('data:image/svg+xml,'));
    assert.equal(await win.webContents.executeJavaScript(
      `document.querySelectorAll('.hh-vendor-pill img,.hh-vendor-pill [style*="mask-image"]').length`),0);
    await physicalClick(win,'.hh-vendor-pill__brand');
    await until(win, `document.querySelectorAll('[role="tab"]').length===3`, 'Pill did not expand');
    await until(win,`JSON.parse(document.querySelector('.hh-vendor-pill-surface').dataset.hhVendorPillState).expanded === true`,
      'The snapshot did not record expansion');
    await until(win, `document.querySelectorAll('.hh-vendor-pill__vector > svg').length===4`,
      'Inline SVGs did not mount after expanding');
    const layout=await win.webContents.executeJavaScript(`({
      layout:document.querySelector('[role="tablist"]')?.getAttribute('aria-orientation'),
      labels:[...document.querySelectorAll('[role="tab"]')].map(node=>node.getAttribute('aria-label')),
      icons:[...document.querySelectorAll('[role="tab"]')].map(node=>node.querySelector('.hh-vendor-pill__vector > svg')?.outerHTML),
      tooltip:getComputedStyle(document.querySelector('[role="tab"]'),'::after').content
    })`);
    assert.equal(layout.layout,'vertical');
    assert.deepEqual(layout.labels,['Hội thoại','Quản lý tài khoản','Điều hướng hội thoại']);
    assert.ok(layout.icons.every(value=>value?.includes('<svg')), JSON.stringify(layout.icons));
    assert.equal(layout.tooltip,'"Hội thoại"');
    await physicalClick(win,'[data-tab-value="accounts"]');
    await until(win, `window.selections.includes('accounts')`, 'Account selection did not dispatch');
    await win.webContents.executeJavaScript(`window.tabUI.setValue('navigation')`);
    await until(win, `document.querySelector('[aria-selected="true"]')?.dataset.tabValue==='navigation'`,
      'Controlled navigation selection did not update');
    await until(win,`JSON.parse(document.querySelector('.hh-vendor-pill-surface').dataset.hhVendorPillState).value==='navigation'`,
      'The snapshot did not record controlled tab selection');
    const before=await win.webContents.executeJavaScript(`({
      x:parseFloat(document.querySelector('.hh-vendor-pill').style.left),
      y:parseFloat(document.querySelector('.hh-vendor-pill').style.top),
      box:document.querySelector('.hh-vendor-pill__brand').getBoundingClientRect().toJSON()
    })`);
    const x=Math.round(before.box.x+before.box.width/2),y=Math.round(before.box.y+before.box.height/2);
    win.webContents.sendInputEvent({type:'mouseMove',x,y});
    win.webContents.sendInputEvent({type:'mouseDown',x,y,button:'left',clickCount:1});
    win.webContents.sendInputEvent({type:'mouseMove',x:x-76,y:y+79,button:'left'});
    win.webContents.sendInputEvent({type:'mouseUp',x:x-76,y:y+79,button:'left'});
    const moved=await until(win, `(()=>{
      const p=document.querySelector('.hh-vendor-pill');
      return parseFloat(p.style.left)<${before.x}-25&&parseFloat(p.style.top)>${before.y}+25;
    })()`, 'The pill did not move with pointer drag');
    assert.ok(moved);
    const retainedPosition=await win.webContents.executeJavaScript(`(()=>{
      const node=document.querySelector('.hh-vendor-pill');
      return {x:parseFloat(node.style.left),y:parseFloat(node.style.top)};
    })()`);
    // Host retains the React island while its tab is hidden. Its viewport then
    // measures 0×0, but the saved x/y must survive until the tab is shown.
    await win.webContents.executeJavaScript(`document.getElementById('tabs').style.display='none'`);
    await pause(90);
    assert.deepEqual(await win.webContents.executeJavaScript(`(()=>{
      const node=document.querySelector('.hh-vendor-pill');
      return {x:parseFloat(node.style.left),y:parseFloat(node.style.top)};
    })()`),retainedPosition,'A hidden/parked tab must not reset the floating pill to (0,0)');
    await win.webContents.executeJavaScript(`document.getElementById('tabs').style.display='block'`);
    await pause(90);
    assert.deepEqual(await win.webContents.executeJavaScript(`(()=>{
      const node=document.querySelector('.hh-vendor-pill');
      return {x:parseFloat(node.style.left),y:parseFloat(node.style.top)};
    })()`),retainedPosition,'Showing a retained tab must restore the dragged pill position');
    assert.equal(await win.webContents.executeJavaScript(
      `document.querySelector('.hh-vendor-pill').dataset.expanded`),'true',
      'Dragging must not accidentally collapse pill');
    await pause(40);
    await win.webContents.executeJavaScript(`document.querySelector('.hh-vendor-pill__brand').click()`);
    await until(win, `document.querySelector('.hh-vendor-pill').dataset.expanded==='false'`,
      'The next real click after a drag must collapse the pill');
    await win.webContents.executeJavaScript(`window.tabUI.dispose()`);
    assert.equal(await win.webContents.executeJavaScript(
      `document.querySelector('.hh-vendor-pill')===null`),true);
    console.log('PASS floating vendor pill: original SVGs, vertical tabs, tooltips, selection, drag, collapse');
    for (const [key,vendor] of Object.entries(vendors)) {
      await win.loadURL(base+'/'+key);
      await until(win, `!!document.querySelector('.${vendor.prefix}-vendor-tabs .hh-vendor-pill')`,
        key+' pill did not mount');
      assert.equal(await win.webContents.executeJavaScript(
        `document.querySelector('.hh-vendor-pill').dataset.vendor`),vendor.id);
      await win.webContents.executeJavaScript(`document.querySelector('.hh-vendor-pill__brand').click()`);
      await until(win, `document.querySelectorAll('[role="tab"]').length===3`,
        key+' pill did not expand');
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-tab-value="accounts"]').click()`);
      await until(win, `document.querySelector('.${vendor.prefix}-account-tab').hidden===false`,
        key+' did not open account panel');
      assert.equal(await win.webContents.executeJavaScript(`window.panels.at(-1)`),'overlay');
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-tab-value="navigation"]').click()`);
      await until(win, `document.querySelector('.${vendor.prefix}-conversations-overlay').hidden===false`,
        key+' did not open navigation');
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-tab-value="chat"]').click()`);
      await until(win, `window.panels.at(-1)==='chat'`,key+' did not return to Chat Workspace');
      const directory=resolve(repo,'.verify-audit/vendor-floating-pill');
      mkdirSync(directory,{recursive:true});
      const image=await win.webContents.capturePage();
      writeFileSync(resolve(directory,key+'.png'),image.toPNG());
      await win.webContents.executeJavaScript(`window.disposeVendor()`);
      console.log('PASS integrated '+vendor.id+': panel isolation and Chat Workspace continuity');
    }
  } finally {
    win.destroy();
    await new Promise(resolve=>server.close(resolve));
  }
}
void run().then(()=>app.quit(),cause=>{console.error(cause);app.exit(1)});
