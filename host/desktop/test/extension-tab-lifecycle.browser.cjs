/* Real Chromium regression: tab X is the only runtime lifecycle trigger.
 * A dispose extension survives tab navigation and panel collapse until X.
 * A retain extension survives even after X. */
const assert = require("node:assert/strict")
const { resolve } = require("node:path")
const root = resolve(__dirname, "../../..")
if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require("electron"), [__filename],
    { cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000 })
  if (child.error) console.error(child.error)
  process.exit(child.status ?? 1)
}
const { buildSync } = require("esbuild")
const { app, BrowserWindow } = require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 1000, height: 740, show: false,
    webPreferences: { backgroundThrottling: false } })
  try {
    win.setPosition(-2000, -2000)
    win.showInactive()
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
      '<!doctype html><body><div id="hh-host-shell"><div id="hh-host-panel">' +
      '<div class="extension-workspace"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div>' +
      '<nav id="hh-extension-rail"></nav></div></div></div></body>'))
    const js = buildSync({ stdin: { contents:
      'import { createExtensionWorkspace } from "./host/desktop/src/extension_workspace.owner.ts"; import { createExtensionTabs, EXTENSION_STORE_ID } from "./host/desktop/src/extension_tabs.owner.ts"; import { createExtensionNotifications } from "./host/desktop/src/extension_notifications.owner.ts"; import { is_hh_error, normalize_error } from "./package/error_contract/src/error.public.ts"; window.makeWorkspace = (execute, contributions, copyRaw, catalogChanged, searchHistory) => createExtensionWorkspace(execute, contributions, copyRaw, catalogChanged, searchHistory, { createTabs: createExtensionTabs, createNotifications: (content,copy) => createExtensionNotifications(content,copy,{isError:is_hh_error,normalizeError:(cause,operation)=>normalize_error(cause,{source:"desktop",operation})}), extensionStoreId: EXTENSION_STORE_ID });',
      resolveDir: root, sourcefile: "extension-tab-lifecycle.ts", loader: "ts" },
      bundle: true, format: "iife", platform: "browser", write: false }).outputFiles[0].text
    await win.webContents.executeJavaScript(js)
    const result = await win.webContents.executeJavaScript(`(async()=> {
      const sleep=ms=>new Promise(done=>setTimeout(done,ms));
      const until=async(p,label)=>{for(let i=0;i<300;i++){if(p())return;await sleep(10)}throw Error('Timeout '+label)};
      const entries=['alpha','beta'].map(id=>({id,name:id.toUpperCase(),description:id,
        version:'1',icon:'git',view:'right.panel',location:'Right Panel',
        capability:'panel.right',installed:true,startup:id==='beta'?'retain':undefined}));
      const mounted=[],disposed=[],closed=[],parked=new Map(),parkedBackend=new Map();
      let shown=null,backend=null,sequence=0,openGate=null;
      const contributions={
        current:()=>shown, switchLifecycle:()=>shown==='beta'?'retain':'dispose',
        lifecycleOf:id=>id==='beta'?'retain':'dispose',
        tabModeOf:id=>id==='gamma'?'independent':undefined,
        isRetained:id=>parked.has(id),
        ownsView:id=>shown===id||parked.has(id),
        park(){
          if(!shown)return false;
          const outlet=document.getElementById('hh-extension-view');
          const holder=document.createElement('div');holder.hidden=true;document.body.append(holder);
          outlet.id='parked-'+shown;outlet.hidden=true;holder.append(outlet);
          parked.set(shown,{outlet,holder});shown=null;return true;
        },
        restore(id,placeholder){
          const saved=parked.get(id);if(!saved)return null;
          parked.delete(id);saved.outlet.id='hh-extension-view';saved.outlet.hidden=false;
          placeholder.replaceWith(saved.outlet);saved.holder.remove();shown=id;return saved.outlet;
        },
        clear(){
          if(shown)disposed.push(shown);
          shown=null;document.getElementById('hh-extension-view')?.replaceChildren();
        },
        disposeRetained(id){
          for(const [key,item] of parked)if(!id||id===key){
            parked.delete(key);disposed.push(key);item.outlet.remove();item.holder.remove();
          }
        },
        async mount(id){
          const input=document.createElement('input');input.value='initial-'+id;
          document.getElementById('hh-extension-view').append(input);mounted.push(id);shown=id;
        },
      };
      const execute=async cmd=>{
        if(cmd.method==='list')return {value:entries,error:null};
        if(cmd.method==='clear'){
          if(backend)parkedBackend.set(backend.id,backend);
          backend=null;return {value:true,error:null};
        }
        if(cmd.method==='activate_retained'){
          const old=parkedBackend.get(cmd.extensionId);
          if(!old)return {value:false,error:null};
          if(backend)parkedBackend.set(backend.id,backend);
          parkedBackend.delete(cmd.extensionId);backend=old;
          return {value:{assetUrl:'http://127.0.0.1:12345/'+old.id+'/panel.html'},error:null};
        }
        if(cmd.method==='open'){
          if(openGate?.id===cmd.extensionId){openGate.started();await openGate.wait;}
          backend={id:cmd.extensionId,instance:++sequence};
          return {value:{reused:false,assetUrl:'http://127.0.0.1:12345/'+backend.id+'/panel.html',
            script:'embedded.js',style:'embedded.css'},error:null};
        }
        if(cmd.method==='close'){
          closed.push(cmd.extensionId);
          if(backend?.id===cmd.extensionId)backend=null;
          parkedBackend.delete(cmd.extensionId);return {value:true,error:null};
        }
        if(cmd.method==='reuse')return {value:backend?.id===cmd.extensionId,error:null};
        throw Error('Unexpected '+cmd.method);
      };
      const workspace=window.makeWorkspace(execute,contributions,async()=>{});
      workspace.setConversation('conversation-a');
      await until(()=>document.querySelectorAll('.hh-extension-home-entry').length===3,'catalog');
      const entry=id=>document.querySelector('.hh-extension-home-entry[data-extension-id="'+id+'"]');
      const tabs=()=>[...document.querySelectorAll('.hh-extension-tab')];
      const active=()=>document.querySelector('.hh-extension-tab[data-active="true"]');
      const add=()=>document.querySelector('.hh-extension-tab-add').click();
      const openFromHome=async id=>{
        entry(id).click();
        await until(()=>shown===id&&document.getElementById('hh-extension-view').querySelector('input'),
          'visible '+id);
      };
      await openFromHome('alpha');
      const alpha=document.getElementById('hh-extension-view');
      alpha.querySelector('input').value='alpha draft';
      add();
      if(disposed.length||closed.length||shown!=='alpha')throw Error('New tab disposed alpha');
      await openFromHome('beta');
      const beta=document.getElementById('hh-extension-view');
      beta.querySelector('input').value='beta draft';
      if(disposed.length||closed.length||!parked.has('alpha'))throw Error('Tab switch disposed alpha');
      workspace.setConversation('conversation-b');
      await sleep(50);
      if(disposed.length||closed.length||shown!=='beta')throw Error('Conversation disposed beta');
      tabs().find(tab=>tab.textContent.includes('ALPHA')).querySelector('.hh-extension-tab-select').click();
      await until(()=>shown==='alpha','restore alpha');
      if(document.getElementById('hh-extension-view')!==alpha ||
        alpha.querySelector('input').value!=='alpha draft'||disposed.length||closed.length)
        throw Error('Dispose policy unmounted on tab switch');
      active().querySelector('.hh-extension-tab-close').click();
      await until(()=>shown==='beta'&&closed.includes('alpha'),'close disposable alpha');
      if(disposed.join(',')!=='alpha'||document.getElementById('hh-extension-view')!==beta||
        beta.querySelector('input').value!=='beta draft')
        throw Error('X did not release ONLY the disposable extension');
      const mountCount=mounted.length;
      active().querySelector('.hh-extension-tab-close').click();
      if(disposed.join(',')!=='alpha'||closed.join(',')!=='alpha' || !beta.isConnected)
        throw Error('X released retained beta');
      await openFromHome('beta');
      if(mounted.length!==mountCount || document.getElementById('hh-extension-view')!==beta)
        throw Error('Retained X failed to preserve its original view');
      window.dispatchEvent(new Event('hh:extension-collapse'));
      await sleep(420);
      if(disposed.join(',')!=='alpha'||closed.join(',')!=='alpha')
        throw Error('Panel collapse unexpectedly disposed an extension');
      // Close a disposable extension while the New tab is selected.
      add();await openFromHome('alpha');
      add();
      const hiddenAlpha=tabs().find(tab=>tab.textContent.includes('ALPHA'));
      hiddenAlpha.querySelector('.hh-extension-tab-close').click();
      await until(()=>closed.filter(id=>id==='alpha').length===2,'close hidden alpha');
      if(disposed.filter(id=>id==='alpha').length!==2)
        throw Error('X on a background tab did not dispose the instance');
      const baseline={mounted:[...mounted],disposed:[...disposed],closed:[...closed]};
      // A newly registered extension may be opened by ExtensionOpen while
      // the Extensions catalog is suppressed (e.g. its right pane was hidden).
      // The Host tab and mounted contribution MUST select the same extension.
      entry('extensions').click();
      if(active().querySelector('.hh-extension-tab-title-text').textContent!=='Extensions')
        throw Error('Could not establish original Extensions tab');
      workspace.showCatalog(false,true);
      entries.push({id:'gamma',name:'GAMMA',description:'newly installed',version:'1',
        icon:'git',view:'right.panel',location:'Right Panel',capability:'panel.right',
        tabMode:'independent',installed:true});
      await workspace.refreshCatalog(true);
      await workspace.openInstalled('gamma');
      await until(()=>shown==='gamma'&&document.getElementById('hh-extension-view').querySelector('input'),
        'new extension mount');
      if(active().querySelector('.hh-extension-tab-title-text').textContent!=='GAMMA')
        throw Error('New extension mounted inside the old Extensions tab');
      const activated=[];
      const onCommand=event=>activated.push(event.detail);
      window.addEventListener('hh:extension-tab-command',onCommand);
      workspace.activateCurrentTab('gamma');
      window.removeEventListener('hh:extension-tab-command',onCommand);
      if(activated.length!==1 || activated[0].extensionId!=='gamma' ||
        activated[0].action!=='activate' ||
        activated[0].tabKey!==Number(active().dataset.tabKey))
        throw Error('Async tab listener readiness did not replay the exact active Host tab key');
      const newlyInstalledTab=active().querySelector('.hh-extension-tab-title-text').textContent;
      // A live agent request cannot mount into a conversation selected after
      // the request. Delay the finite Runtime receipt at a deterministic gate.
      entries.push({id:'delta',name:'DELTA',description:'agent target',version:'1',icon:'git',
        view:'right.panel',location:'Right Panel',capability:'panel.right',installed:true});
      await workspace.refreshCatalog(true);
      let started,release;
      const received=new Promise(done=>started=done);
      openGate={id:'delta',started,wait:new Promise(done=>release=done)};
      const activation=workspace.openInstalled('delta','conversation-b').then(()=>false,()=>true);
      await received;
      workspace.setConversation('conversation-c');
      release();
      if(!await activation || mounted.includes('delta') || shown==='delta')
        throw Error('Stale agent activation mounted after conversation navigation');
      return {...baseline,retainedConnected:beta.isConnected,tabCount:tabs().length,newlyInstalledTab};
    })()`)
    assert.deepEqual(Array.from(result.mounted), ["alpha", "beta", "alpha"], JSON.stringify(result))
    assert.deepEqual(Array.from(result.disposed), ["alpha", "alpha"], JSON.stringify(result))
    assert.deepEqual(Array.from(result.closed), ["alpha", "alpha"], JSON.stringify(result))
    assert.equal(result.retainedConnected, true)
    assert.equal(result.newlyInstalledTab, 'GAMMA')
    console.log("PASS Chromium: dispose only on X (active/hidden); retain survives X; switching, navigation and collapse preserve")
  } finally { win.destroy() }
}
void run().then(()=>app.quit(),cause=>{console.error(cause);app.exit(1)})
