/* Real Chromium + production renderer/SDKs + generic Host tabs; fake HTTP peer only. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '../../..')
const scenario = `(async()=>{
        const sleep=()=>new Promise(done=>setTimeout(done,30))
        const until=async(p,label)=>{for(let i=0;i<700;i++){if(p())return;await sleep()}throw Error('Timeout '+label+': '+document.body.innerText)}
        await until(()=>document.querySelector('#root textarea')&&!document.querySelector('#root .composer-area[aria-busy="true"]'),'primary')
        const main=document.querySelector('#root textarea')
        const open=id=>window.desktopNative.pages.open('chat-workspace',{id,title:'Conversation '+id})
        const conversationButton=id=>document.querySelector('#root .left-panel__conversation[title="Conversation '+id+'"]')
        const selectMain=id=>{const button=conversationButton(id);if(!button)throw Error('Missing conversation '+id);button.click()}
        const sidebarMenu=async id=>{
          conversationButton(id).closest('.left-panel__conversation-row').querySelector('.left-panel__conversation-actions-button').click()
          await sleep()
          const action=[...document.querySelectorAll('[role="menuitem"]')].find(node=>/thanh bên|sidebar/i.test(node.textContent))
          if(!action)throw Error('Missing sidebar action')
          action.click(); await sleep()
        }
        const mainRequests=id=>{
          const secondaryIds=new Set(window.requests.filter(r=>r.method==='open'&&r.secondary).map(r=>r.viewId))
          return window.requests.filter(r=>r.method==='open'&&r.conversationId===id&&!r.secondary&&!secondaryIds.has(r.viewId))
        }
        await sidebarMenu('a')
        await until(()=>document.body.innerText.includes('đang mở ở chat chính'),'main-to-sidebar conflict banner')
        if(document.querySelector('.hh-sidebar-chat')||document.querySelector('.hh-owner-page'))throw Error('Main conversation opened in sidebar')
        if(document.querySelector('#root textarea')!==main||mainRequests('a').length!==1)throw Error('Rejected sidebar open changed main viewport')
        // Host-origin activation must be rejected by the application too, not Host business logic.
        open('a'); await sleep()
        if(document.querySelector('.hh-owner-page'))throw Error('Host-origin activation bypassed surface ownership')
        open('b'); selectMain('b') // Same-tick open/select must already see the sidebar claim.
        await until(()=>document.querySelector('.hh-sidebar-chat textarea')&&!document.querySelector('.hh-sidebar-chat .composer-area[aria-busy="true"]'),'sidebar b')
        const b=document.querySelector('.hh-owner-page:not([hidden])'), draft=b.querySelector('textarea')
        selectMain('b')
        await until(()=>document.body.innerText.includes('đang mở trong thanh bên'),'sidebar-to-main conflict banner')
        if(mainRequests('b').length||document.querySelector('#root textarea')!==main)throw Error('Sidebar conversation replaced main chat')
        if(!conversationButton('a').classList.contains('is-active')||conversationButton('b').classList.contains('is-active'))throw Error('Rejected navigation left optimistic selection behind')
        let historyFailure
        try {await window.navigateFixture({view:'home',conversationId:'b'})} catch(cause){historyFailure=cause}
        if(historyFailure?.type!=='state_error'||mainRequests('b').length)throw Error('History bypassed sidebar ownership')
        const setValue=(input,text)=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,text);input.dispatchEvent(new Event('input',{bubbles:true}))}
        setValue(draft,'Keep this draft'); await sleep()
        open('c'); await until(()=>document.querySelectorAll('.hh-sidebar-chat textarea').length===2,'sidebar c')
        selectMain('b'); await sleep()
        if(mainRequests('b').length||document.querySelector('#root textarea')!==main)throw Error('Hidden sidebar tab did not retain its conversation')
        open('b'); await sleep()
        if(b.querySelector('textarea')!==draft||draft.value!=='Keep this draft')throw Error('Tab activation reset composer')
        if(document.querySelector('#root textarea')!==main)throw Error('Sidebar replaced primary composer')
        setValue(draft,'Send survives X'); await sleep()
        b.querySelector('.chat-composer__send').click()
        await until(()=>window.requests.some(r=>r.method==='send'),'send dispatched')
        const viewId=window.requests.find(r=>r.method==='open'&&r.conversationId==='b').viewId
        window.desktopNative.pages.close('chat-workspace','b'); await sleep()
        if(window.requests.some(r=>r.method==='release_view'&&r.viewId===viewId))throw Error('Released while Send receipt pending')
        window.finishSend()
        await until(()=>window.requests.some(r=>r.method==='release_view'&&r.viewId===viewId),'release after receipt')
        if(window.requests.some(r=>['cancel','delete_conversation'].includes(r.method)))throw Error('X affected conversation lifecycle')
        if(document.querySelector('#root textarea')!==main)throw Error('X affected main chat')
        // X releases presentation ownership. It must now be possible to use B in main.
        selectMain('b')
        await until(()=>mainRequests('b').length===1&&document.querySelector('#root textarea')!==main,'main b after sidebar X')
        await sidebarMenu('b')
        if(window.requests.filter(r=>r.method==='open'&&r.conversationId==='b'&&r.secondary).length!==1)throw Error('New main owner could be duplicated in sidebar')
        window.desktopNative.pages.close('chat-workspace','c') // Close/select below intentionally share a tick.
        selectMain('c'); await until(()=>mainRequests('c').length===1,'main c')
        open('b'); await until(()=>document.querySelector('.hh-owner-page:not([hidden]) textarea'),'reopen b')
        await sidebarMenu('a')
        await until(()=>window.requests.some(r=>r.method==='open'&&r.conversationId==='a'&&r.secondary),'former main a now available in sidebar')
        const bOpens=window.requests.filter(r=>r.method==='open'&&r.conversationId==='b')
        if(bOpens.at(-1).viewId===viewId)throw Error('Reopened with stale view identity')
        const streams=window.streams.length
        window.disposeFixture()
        return {streams,bOpens:bOpens.length,release:true,exclusive:true}
      })()`
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process')
  const directory = fs.mkdtempSync(path.join(root, '.verify-audit/sidebar-renderer-'))
  try {
    const fixture = `
import {createExtensionTabs} from '${path.join(root,'host/desktop/src/extension_tabs.owner.ts').replaceAll('\\','/')}'
import '${path.join(root,'package/chat-workspace/src/ui/runtime.public.tsx').replaceAll('\\','/')}'
const conversations=['a','b','c'].map(id=>({id,title:'Conversation '+id,repositoryPath:'D:/fixture'}))
const model={model_id:'m',name:'Fixture',provider:'openai',reasoning_efforts:[],context_limit:10000}
const requests=[]; window.requests=requests
const views=new Map(); let finishSend; window.finishSend=()=>finishSend?.()
window.fetch=async (_url,options)=>{
 const req=JSON.parse(options.body).request; requests.push(req)
 let value=true
 if(req.method==='bootstrap') value={conversations,selectedId:'a',activeModelId:'m',models:[model],accessOptions:[{id:'none',label:'None',network_access:'none'}],activeSends:[],pendingWorkspaceAccess:[]}
 else if(req.method==='open'){views.set(req.viewId,req.conversationId);value={model_id:'m'}}
 else if(req.method==='resync') value={conversationId:req.conversationId,viewId:req.viewId,atTail:true,rows:[{type:'reply',id:'reply-'+req.conversationId,content:'Transcript '+req.conversationId}],activities:[],status:'',conversations}
 else if(req.method==='get_access') value='none'
 else if(req.method==='get_filesystem_mode') value='workspace_rw_deny'
 else if(req.method==='get_host_loopback') value=false
 else if(['get_read_only_folders','draft_queue_list','workspace_access_pending','extension_deploy_pending','terminal_unsandboxed_pending'].includes(req.method)) value=[]
 else if(req.method==='mcp_list') value={revision:0,servers:[]}
 else if(req.method==='send'){await new Promise(done=>{finishSend=done});value={accepted:true,sendId:req.input.id}}
 else if(req.method==='release_view') {views.delete(req.viewId);value=true}
 return new Response(JSON.stringify({value,error:null}),{status:200})
}
const streams=[]; window.streams=streams
window.EventSource=class {static CLOSED=2; readyState=1; constructor(){streams.push(this)} close(){this.readyState=2}}
const tabs=createExtensionTabs({icon:()=>document.createElement('span'),open(){},home(){},refresh(){},close(){throw Error('Owner page must not close an extension')},searchSubmit(){},searchActivate(){},searchClose(){}})
window.tabs=tabs
window.desktopNative={pages:{register:(id,receive)=>tabs.registerPages(id,receive),open:(id,page)=>tabs.openPage(id,page),update:(id,page)=>tabs.updatePage(id,page),close:(id,page)=>tabs.closePage(id,page)},
 shellReady:async()=>{},setLanguage(){},setLayoutState(){},activeRepository(){},extensionConversation(){},navigationVisit(){},navigationForgetConversation(){},setNavigationHandler(handler){window.navigateFixture=handler;return ()=>{}},mountOverviewAction(){return ()=>{}},copyText:async()=>({value:true,error:null})}
window.disposeFixture=window.hhChatWorkspaceRuntime.mount(document.getElementById('root'),{assetBase:'http://fixture.invalid/token/',runtimeId:'root',slotIds:{topbar:'topbar'}},()=>{})
`
    fs.writeFileSync(path.join(directory, 'fixture.tsx'), fixture)
    const built = spawnSync('bun', ['build', path.join(directory, 'fixture.tsx'), '--target=browser', '--outdir', directory], { cwd: root, encoding: 'utf8', windowsHide: true })
    assert.equal(built.status, 0, built.stdout + built.stderr)
    fs.writeFileSync(path.join(directory, 'index.html'), '<!doctype html><link rel="stylesheet" href="fixture.css"><style>body{margin:0;background:#101010}#root{width:850px;height:800px}#hh-extension-content{position:absolute;left:850px;top:52px;width:550px;height:748px}.hh-owner-page{position:absolute;inset:0}.hh-owner-page[hidden]{display:none}#hh-extension-tabs{position:absolute;left:850px;top:0;display:flex}</style><div id="topbar"></div><div id="root"><div id="hh-chat-plugin-root"></div></div><div id="hh-extension-tabs"></div><div id="hh-extension-content"></div><script type="module" src="fixture.js"></script>')
    if (process.argv.includes('--dom-only')) {
      fs.writeFileSync(path.join(directory, 'runner.mjs'), `
import {Window} from '${path.join(root,'host/desktop/node_modules/happy-dom/lib/index.js').replaceAll('\\','/')}'
const win=new Window({url:'https://fixture.invalid/'})
globalThis.window=win
for(const name of ['document','navigator','Node','Element','HTMLElement','HTMLTextAreaElement','Event','MouseEvent','MessageEvent','MutationObserver','ResizeObserver','IntersectionObserver','DOMParser','HTMLImageElement','HTMLDialogElement','HTMLInputElement','HTMLSelectElement','HTMLButtonElement','SVGElement'])globalThis[name]=name==='document'?win.document:win[name]
globalThis.getComputedStyle=win.getComputedStyle.bind(win)
globalThis.requestAnimationFrame=win.requestAnimationFrame.bind(win)
globalThis.cancelAnimationFrame=win.cancelAnimationFrame.bind(win)
globalThis.localStorage=win.localStorage
Object.defineProperty(globalThis,'EventSource',{get:()=>win.EventSource})
globalThis.fetch=(...args)=>win.fetch(...args)
win.document.body.innerHTML='<div id="topbar"></div><div id="root"><div id="hh-chat-plugin-root"></div></div><div id="hh-extension-tabs"></div><div id="hh-extension-content"></div>'
try {
 await import('./fixture.js')
 const result=await ${scenario}
 if(result.streams!==1)throw Error('Expected one shared SSE stream')
 console.log('PASS production sidebar renderer DOM lifecycle',JSON.stringify(result))
} finally {win.disposeFixture?.();await win.happyDOM.abort();await win.happyDOM.close()}
process.exit(0)
`)
      const run = spawnSync('bun', [path.join(directory, 'runner.mjs')], {cwd:root,stdio:'inherit',windowsHide:true,timeout:45000})
      if(run.error)throw run.error
      process.exitCode=run.status??1
    } else {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    const run = spawnSync(require(path.join(root, 'host/desktop/node_modules/electron')), [__filename, directory], { cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 90000 })
    if (run.error) throw run.error
    process.exitCode = run.status ?? 1
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
} else {
  const { app, BrowserWindow } = require('electron')
  app.disableHardwareAcceleration()
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1450, height: 900, webPreferences: { backgroundThrottling: false } })
    const errors = []
    win.webContents.on('console-message', (_event, level, message) => { if(level >= 2) errors.push(message) })
    try {
      await win.loadFile(path.join(process.argv[2], 'index.html'))
      const result = await win.webContents.executeJavaScript(scenario)
      assert.equal(result.streams, 1, 'All SDK viewports share one SSE connection')
      assert.equal(result.release, true)
      assert.equal(result.exclusive, true)
      assert.deepEqual(errors, [])
      console.log('PASS sidebar renderer: independent drafts, pending Send survives X, primary retained, fresh reopen, shared SSE, exclusive surfaces with banners')
    } finally { win.destroy() }
  }).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
}
