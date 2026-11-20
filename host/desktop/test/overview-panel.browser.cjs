/* Real Chromium, real view owner and existing extension workspace activation.
 * No alternative lifecycle owner or Git-specific Host code in this fixture. */
const assert = require("node:assert/strict")
const { createServer } = require("node:http")
const { readFileSync, mkdirSync, writeFileSync } = require("node:fs")
const { resolve, join } = require("node:path")
const root = resolve(__dirname, "../../..")
const domOnly = process.argv.includes("--dom-only")
if (!process.versions.electron && !domOnly) {
  const { spawnSync } = require("node:child_process")
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(require("electron"), [__filename], { cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000 })
  if (child.error) console.error(child.error)
  process.exit(child.status ?? 1)
}
const { buildSync } = require("esbuild")
// The DOM-only mode exercises the same fixture when Chromium cannot launch.
// It intentionally does not claim geometry or screenshot verification.
const { app, BrowserWindow } = domOnly ? (() => {
  const { Window } = require("happy-dom")
  class DomWindow {
    constructor() {
      this.window = new Window({ settings: { enableJavaScriptEvaluation: true,
        disableJavaScriptFileLoading: false, disableCSSFileLoading: false, enableCSSFileLoading: true } })
      this.window.console=console
      // Happy DOM otherwise performs a synchronous self-fetch, blocking the
      // fixture HTTP server on this same Node event loop.
      const create = this.window.document.createElement.bind(this.window.document)
      this.window.document.createElement = (tag, options) => {
        const element = create(tag, options)
        if (tag === "script") element.async = true
        return element
      }
      this.window.HTMLElement.prototype.animate = () => ({ finished: Promise.resolve(), cancel() {} })
      this.webContents = {
        executeJavaScript: async code => this.window.eval(code),
        insertCSS: async css => { const style=this.window.document.createElement("style"); style.textContent=css;this.window.document.head.append(style) },
      }
    }
    async loadURL(url) { this.window.happyDOM.setURL(url);this.window.document.write(await (await fetch(url)).text()) }
    destroy() { void this.window.happyDOM.abort() }
  }
  return { BrowserWindow: DomWindow, app: { whenReady: async()=>{}, commandLine: {appendSwitch(){}}, quit(){}, exit(code){process.exitCode=code} } }
})() : require("electron")
app.commandLine.appendSwitch("disable-gpu")
async function run() {
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    if (path.endsWith(".css")) { res.writeHead(200, { "content-type": "text/css" }); res.end(""); return }
    if (path.endsWith("/embedded.js")) {
      const id = path.split("/")[1]
      res.writeHead(200, { "content-type": "application/javascript" })
      res.end(`window.owner.register({extensionId:${JSON.stringify(id)},viewIds:['panel'],switchLifecycle:'retain',mount({runtimeId,publishOverview}) {
        window.mounts.push(${JSON.stringify(id)});
        window.publishers[${JSON.stringify(id)}]=publishOverview;
        document.getElementById(runtimeId).textContent=${JSON.stringify(id)};
        return () => window.disposals.push(${JSON.stringify(id)});
      }});`)
      return
    }
    res.writeHead(200, { "content-type": "text/html" })
    res.end(`<!doctype html><div id="root"><div id="hh-host-shell" data-overview-open="false">
      <main id="hh-host-workspace" class="hh-workspace-outlet"><div class="hh-ui hh-chat-layout" style="--hh-navigation-width:180px" data-navigation-open="true">
        <aside class="left-panel-host"></aside>
        <section class="hh-chat-pane"><div class="hh-chat-container">
          <header class="chat-header" style="display:flex;justify-content:flex-end;gap:4px;align-items:center;height:53px;box-sizing:border-box">
            <div class="chat-header__layout-actions"><span id="anchor" data-host-overview-anchor></span></div>
          </header><div class="chat-transcript-region"><div class="chat-transcript"><div class="transcript-inner"><div class="transcript-row" style="height:2000px">Transcript</div></div></div></div>
          <div class="chat-composer-dock" style="height:70px"><div class="composer-area">Composer</div></div>
        </div></section>
      </div></main>
      <section id="hh-host-panel" class="hh-right-panel-slot" data-panel-phase="closed" data-shell-open="false">
        <div id="hh-extension-content"><section id="hh-extension-view"></section></div>
        <nav id="hh-extension-rail"></nav>
      </section>
      <button id="hh-host-right-toggle" class="hh-right-panel-toggle" aria-pressed="false">Right Panel</button>
    </div></div>`)
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const base = `http://127.0.0.1:${server.address().port}`
  let win
  try {
    await app.whenReady()
    win = new BrowserWindow({ show: false, width: 1100, height: 740, webPreferences: { backgroundThrottling: false } })
    if (!domOnly) { win.setPosition(-2000, -2000); win.showInactive() }
    await win.loadURL(base + "/host.html")
    const js = buildSync({ stdin: { contents: `import {createViewContributionOwner} from './host/desktop/src/view_contributions.owner.ts';
      import {createOverviewPanel} from './host/desktop/src/overview_panel.owner.ts';
      import {createExtensionWorkspace as createWorkspaceOwner} from './host/desktop/src/extension_workspace.owner.ts';
      import {createExtensionTabs, EXTENSION_STORE_ID} from './host/desktop/src/extension_tabs.owner.ts';
      import {createExtensionNotifications} from './host/desktop/src/extension_notifications.owner.ts';
      const createExtensionWorkspace=(execute,contributions,copyRaw,catalogChanged,searchHistory)=>
        createWorkspaceOwner(execute,contributions,copyRaw,catalogChanged,searchHistory,{
          createTabs:createExtensionTabs,createNotifications:createExtensionNotifications,extensionStoreId:EXTENSION_STORE_ID});
      import {createHostLanguageOwner} from './host/desktop/src/language_owner.ts';
      window.factories={createViewContributionOwner,createOverviewPanel,createExtensionWorkspace,createHostLanguageOwner};`,
      resolveDir: root, sourcefile: "overview-test.ts", loader: "ts" }, bundle: true, platform: "browser", format: "iife", write: false }).outputFiles[0].text
    await win.webContents.executeJavaScript(js)
    await win.webContents.insertCSS(readFileSync(join(root, "host/desktop/src/desktop_shell.css"), "utf8"))
    await win.webContents.insertCSS(readFileSync(join(root, "host/desktop/src/extension_tabs.css"), "utf8"))
    await win.webContents.insertCSS(readFileSync(join(root, "package/chat-ui-react/src/presentation/navigation/split_layout.css"), "utf8"))
    await win.webContents.insertCSS(readFileSync(join(root, "package/chat-ui-react/src/presentation/chat_container/styles.css"), "utf8"))
    await win.webContents.insertCSS(readFileSync(join(root, "package/chat-ui-react/src/presentation/chat_container/theme.css"), "utf8"))
    await win.webContents.insertCSS(readFileSync(join(root, "host/desktop/src/overview_panel.css"), "utf8"))
    const result = await win.webContents.executeJavaScript(`(async()=>{
      const check=(condition,message)=>{if(!condition)throw Error(message)};
      const pause=()=>new Promise(done=>setTimeout(done,10));
      const until=async(fn,label)=>{for(let n=0;n<300;n++){if(fn())return;await pause()}throw Error(label)};
      window.mounts=[];window.disposals=[];window.publishers={};
      const {createViewContributionOwner,createOverviewPanel,createExtensionWorkspace,createHostLanguageOwner}=window.factories;
      const language=createHostLanguageOwner('vi');
      window.owner=createViewContributionOwner();
      const calls=[],errors=[];
      window.debugCalls=calls;window.debugErrors=errors;
      const spec=id=>({enabled:true,label:id==='alpha'?'Changes':'Activity',
        labels:id==='alpha'?{vi:'Thay đổi',en:'Changes'}:{vi:'Hoạt động',en:'Activity'},
        icon:'git',summary:id==='alpha'?'diff':'text',action:'open-extension',target:id});
      let entries=['alpha','beta'].map(id=>({id,name:id,description:id,version:'1',icon:'git',location:'Right Panel',view:'right.panel',capability:'panel.'+id,installed:false,overview:spec(id)}));
      let ui;
      const panel=createOverviewPanel({views:window.owner,language,openExtension:id=>ui.openFromOverview(id),openCatalog:()=>ui.toggleCatalog(),report:e=>errors.push(e)});
      let detachOverview=panel.attach('anchor');
      ui=createExtensionWorkspace(async request=>{
        calls.push(request);
        if(request.method==='list')return {value:entries,error:null};
        if(request.method==='open')return {value:{extensionId:request.extensionId,reused:false,assetUrl:${JSON.stringify(base)}+'/'+request.extensionId+'/panel.html',script:'embedded.js',style:'embedded.css'},error:null};
        if(request.method==='activate_retained')return {value:true,error:null};
        return {value:true,error:null};
      },window.owner,async()=>{},next=>panel.setEntries(next));
      ui.setConversation('conversation-a');
      await ui.refreshCatalog(true);
      const toggle=document.getElementById('hh-overview-toggle'), popup=document.getElementById('hh-overview-panel');
      const shell=document.getElementById('hh-host-shell');
      const middle=document.querySelector('.hh-chat-pane');
      const chat=document.querySelector('.hh-chat-container');
      const transcript=document.querySelector('.chat-transcript');
      const content=document.querySelector('.transcript-inner');
      const composer=document.querySelector('.chat-composer-dock');
      const initiallyMiddleWidth=middle.getBoundingClientRect().width;
      const initiallyChatWidth=chat.getBoundingClientRect().width;
      const initiallyTranscript=transcript.getBoundingClientRect();
      const initiallyContentWidth=content.getBoundingClientRect().width;
      const initiallyComposerWidth=composer.getBoundingClientRect().width;
      const initiallyScrollWidth=transcript.scrollWidth;
      const initialPaddingTop=parseFloat(getComputedStyle(content).paddingTop);
      const overviewLeftAtRest=document.getElementById('hh-overview-toggle').getBoundingClientRect().left;
      transcript.scrollTop=173;
      const initiallyScrollTop=transcript.scrollTop;
      check(document.getElementById('anchor').nextElementSibling===null,
        'ChatContainer must not mount a competing Right Panel action');
      if (!${domOnly}) check(toggle.getBoundingClientRect().right <= document.getElementById('hh-host-right-toggle').getBoundingClientRect().left,
        'Overview is not left of the permanent Host Right Panel action');
      const rightButton=document.getElementById('hh-host-right-toggle');
      const artwork=toggle.querySelector('svg');
      check(artwork?.getAttribute('data-lucide')==='list' && artwork.children.length===6,
        'Overview icon is not the installed Lucide List');
      if (!${domOnly}) {
        const a=getComputedStyle(toggle),b=getComputedStyle(rightButton);
        check(a.color===b.color && a.backgroundColor===b.backgroundColor
          && toggle.getBoundingClientRect().width===rightButton.getBoundingClientRect().width
          && toggle.getBoundingClientRect().height===rightButton.getBoundingClientRect().height,
          'Overview default appearance differs from Right Panel icon');
        // The Host action must never disappear or become a React-owned
        // ChatContainer button when tabs/panel open and close.
        const originalOverviewLeft=toggle.getBoundingClientRect().left;
        const originalArtwork=toggle.querySelector('svg');
        const hostArtwork=rightButton;
        for(let index=0;index<4;index++){
          shell.dataset.rightPanelOpen='true';
          check(getComputedStyle(rightButton).visibility==='visible',
            'Permanent Right Panel button disappeared while panel was open');
          check(rightButton.getBoundingClientRect().width===30,
            'Right Panel button lost its fixed layout width');
          check(Math.abs(toggle.getBoundingClientRect().left-originalOverviewLeft)<.5,
            'Overview icon jumped horizontally when opening a tab');
          shell.dataset.rightPanelOpen='false';
          check(Math.abs(toggle.getBoundingClientRect().left-originalOverviewLeft)<.5,
            'Overview icon jumped horizontally when closing a tab');
          check(toggle.querySelector('svg')===originalArtwork,
            'Overview icon was recreated during tab switching');
          check(rightButton===hostArtwork && rightButton.parentElement===shell,
            'Right Panel button was reparented into ChatContainer');
        }
      }
      toggle.click();check(!popup.hidden,'popup did not open');
      if (!${domOnly}) {
        for (const selector of ['header', ':scope > .hh-overview-row',
            ':scope > .hh-overview-row span']) {
          const element=popup.querySelector(selector);
          check(element && getComputedStyle(element).fontSize==='13.5px',
            'Overview chrome font size differs from 13.5px: '+selector);
        }
      }
      check(popup.querySelector('header')?.textContent==='Tổng quan','Host Overview title is not localized');
      check(popup.querySelector(':scope > .hh-overview-row')?.textContent?.includes('Tiện ích mở rộng'),
        'Host catalog label is not localized');
      language.set('en');
      check(popup.querySelector('header')?.textContent==='Overview' &&
        toggle.title==='Overview' && popup.getAttribute('aria-label')==='Overview',
        'Host Overview chrome did not update when switching to English');
      check(popup.querySelector(':scope > .hh-overview-row')?.textContent?.includes('Extensions'),
        'Host catalog did not update when switching to English');
      language.set('vi');
      check(toggle.getAttribute('aria-pressed')==='true','Overview active status is not pressed');
      rightButton.setAttribute('aria-pressed','true');
      if (!${domOnly}) {
        const a=getComputedStyle(toggle),b=getComputedStyle(rightButton);
        check(a.color===b.color && a.backgroundColor===b.backgroundColor,
          'Overview active foreground/background differs from Right Panel');
      }
      rightButton.setAttribute('aria-pressed','false');
      check(chat.dataset.hostOverviewOpen==='true','Host did not allocate chat content for Overview');
      check(!popup.querySelector('header button'),'Overview still has a close button');
      check(popup.parentElement===chat,'Host Overview box is not inside the Chat Workspace region');
      check(document.getElementById('hh-host-workspace').contains(popup),'Overview escaped the Host workspace');
      check(!document.getElementById('hh-host-overview-box-slot'),'Chat Workspace created a separate Overview outlet');
      const extensionsSvg=popup.querySelector(':scope > .hh-overview-row svg');
      check(extensionsSvg?.style.fill.toLowerCase()==='currentcolor','Extensions icon uses default black fill: '+extensionsSvg?.outerHTML);
      const chevron=popup.querySelector('.hh-overview-chevron');
      check(chevron?.tagName.toLowerCase()==='svg' && chevron.getAttribute('width')==='20',
        'Extensions chevron is not the normal-size library icon');
      const extensionCatalog=popup.querySelector(':scope > .hh-overview-row');
      extensionCatalog.click();
      check(document.querySelector('.extension-catalog-toggle').getAttribute('aria-pressed')==='true',
        'Overview Extensions entry did not open catalog');
      extensionCatalog.click();
      check(document.querySelector('.extension-catalog-toggle').getAttribute('aria-pressed')==='false',
        'Overview Extensions entry could not close catalog');
      if (!${domOnly}) {
        // The popup always has its final 320px geometry, even while opacity
        // and position animate on the compositor. Never tween its width.
        const initialPopup=popup.getBoundingClientRect();
        check(initialPopup.width>300 && initialPopup.width<=320,'Overview first frame is a skinny animated box');
        check(initialPopup.height>60 && initialPopup.height<240,'Overview first frame becomes a tall rectangle');
        const frameZero=content.getBoundingClientRect().width;
        check(Math.abs(frameZero-initiallyContentWidth)<4,
          'Overview reading width jumped before the first animation frame');
        // Sample opening frames: the content/composer reserve must follow
        // the same split timing as the popup rather than snapping 344px.
        const openingFrames=[];
        let recording=true;
        const capture=()=>{
          openingFrames.push({reserve:parseFloat(getComputedStyle(chat)
            .getPropertyValue('--hh-overview-inline-reserve')),
            opacity:parseFloat(getComputedStyle(popup).opacity),
            content:content.getBoundingClientRect().width});
          if(recording)requestAnimationFrame(capture);
        };
        requestAnimationFrame(capture);
        await new Promise(done=>setTimeout(done,370));
        recording=false;
        check(openingFrames.some(f=>f.reserve>20&&f.reserve<325),
          'Overview opening jumped instead of easing its chat reservation');
        check(openingFrames.some(f=>f.opacity>.05&&f.opacity<.95),
          'Overview popup did not fade in across rendered frames');
        check(Math.abs(openingFrames.at(-1).reserve-344)<2,
          'Overview opening did not finish its chat allocation');
        const chatBounds=chat.getBoundingClientRect(), panelBounds=popup.getBoundingClientRect();
        check(Math.abs(chatBounds.right-panelBounds.right-12)<1,'Overview box is not 12px from chat right edge');
        const scrollBounds=transcript.getBoundingClientRect();
        const contentBounds=content.getBoundingClientRect(), composerBounds=composer.getBoundingClientRect();
        check(Math.abs(initiallyChatWidth-chatBounds.width)<1,'Opening Overview resized Chat Workspace');
        check(Math.abs(scrollBounds.right-initiallyTranscript.right)<1,'Opening Overview moved the chat scrollbar');
        check(transcript.scrollWidth===initiallyScrollWidth,'Opening Overview introduced horizontal scrolling');
        check(transcript.scrollTop===initiallyScrollTop,'Opening Overview changed the transcript scroll position');
        check(Math.abs(middle.getBoundingClientRect().width-initiallyMiddleWidth)<1,'Overview changed the width of the middle panel');
        check(panelBounds.left>=chatBounds.left && panelBounds.right<=chatBounds.right,'Overview escapes the Chat Workspace region');
        check(Math.abs(initiallyContentWidth-contentBounds.width-344)<1,
          'Opening Overview did not reserve 344px horizontally for content');
        check(Math.abs(initiallyComposerWidth-composerBounds.width-344)<1,
          'Opening Overview did not narrow the composer by the same amount');
        check(Math.abs(parseFloat(getComputedStyle(content).paddingTop)-initialPaddingTop)<1,
          'Opening Overview wrongly pushed the whole transcript vertically');
        check(contentBounds.right<=panelBounds.left-12,
          'Overview overlaps the transcript content instead of sharing horizontal space');
        check(composerBounds.right<=panelBounds.left-12,
          'Overview overlaps the composer instead of sharing horizontal space');
        const style=getComputedStyle(content), readable=contentBounds.width
          - parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
        check(readable>=480,
          'Overview squeezed the reading text too narrowly: '+readable);
        check(panelBounds.height>60 && panelBounds.height<240,'Overview became a full-height panel instead of a compact popup');
        check(panelBounds.top>=document.querySelector('.chat-header').getBoundingClientRect().bottom-1,'Overview covers shared header');
        // Reverse an in-flight compositor/layout transition without
        // recreating the popover or moving the chat scroll viewport.
        toggle.click();
        check(popup.hidden && chat.dataset.hostOverviewOpen==='false','Icon did not close Overview');
        check(Math.abs(content.getBoundingClientRect().width-initiallyContentWidth)>100,
          'Closing Overview snapped the content reservation in one frame');
        await new Promise(done=>setTimeout(done,370));
        check(Math.abs(content.getBoundingClientRect().width-initiallyContentWidth)<1,
          'Closing Overview did not restore transcript content width');
        check(Math.abs(composer.getBoundingClientRect().width-initiallyComposerWidth)<1,
          'Closing Overview did not restore composer width');
        toggle.click();check(!popup.hidden && chat.dataset.hostOverviewOpen==='true','Icon did not reopen Overview');
        await new Promise(done=>setTimeout(done,370));
        shell.style.transition='none';
        document.getElementById('hh-host-panel').dataset.panelPhase='ready';
        document.getElementById('hh-host-panel').dataset.shellOpen='true';
        shell.style.setProperty('--hh-right-panel-visible-width','190px');
        await new Promise(done=>setTimeout(done,360));
        const shifted=popup.getBoundingClientRect(), right=document.getElementById('hh-host-panel').getBoundingClientRect();
        const overviewWhenPanelOpen=toggle.getBoundingClientRect();
        const hostActionWhenPanelOpen=rightButton.getBoundingClientRect();
        check(overviewWhenPanelOpen.right<=chat.getBoundingClientRect().right-11
          && Math.abs(chat.getBoundingClientRect().right-overviewWhenPanelOpen.right-12)<1,
          'Overview crossed out of ChatContainer into Right Panel');
        check(toggle.closest('.hh-chat-container')===chat &&
          toggle.closest('.chat-header')===chat.querySelector('.chat-header'),
          'Overview lost ownership of the ChatContainer header');
        check(overviewWhenPanelOpen.right<=hostActionWhenPanelOpen.left-8,
          'Overview overlaps the fixed Right Panel icon');
        const hit=document.elementFromPoint(
          overviewWhenPanelOpen.left+overviewWhenPanelOpen.width/2,
          overviewWhenPanelOpen.top+overviewWhenPanelOpen.height/2);
        check(hit===toggle || toggle.contains(hit),
          'Overview is covered by the opened Right Panel header');
        const rightHeader=document.createElement('header');
        rightHeader.className='hh-right-panel-header';
        rightHeader.innerHTML='<div class="hh-extension-tabs"><button class="hh-extension-tab-add">+</button></div>';
        document.getElementById('hh-host-panel').append(rightHeader);
        const addTab=rightHeader.querySelector('.hh-extension-tab-add').getBoundingClientRect();
        check(addTab.left>=right.left && addTab.left>=overviewWhenPanelOpen.right+3,
          'Overview is painted over the extension tab controls');
        rightHeader.remove();
        check(shifted.right<=right.left+1 && shifted.right<=chat.getBoundingClientRect().right,
          'Overview escapes Chat Workspace or overlaps the Right Panel');
        check(Math.abs(transcript.getBoundingClientRect().right-chat.getBoundingClientRect().right)<1,
          'Chat scrollbar was displaced by Overview while Right Panel was open');
        const delta=transcript.getBoundingClientRect().width-content.getBoundingClientRect().width;
        check(Math.abs(delta-(initiallyTranscript.width-initiallyContentWidth))<2,
          'Overview is still reserving horizontal space while Right Panel is open: '+delta);
        check(Math.abs(composer.getBoundingClientRect().right-chat.getBoundingClientRect().right)<2,
          'Overview still shrinks composer with Right Panel open');
        document.getElementById('hh-host-panel').dataset.panelPhase='closed';
        document.getElementById('hh-host-panel').dataset.shellOpen='false';
        shell.style.setProperty('--hh-right-panel-visible-width','0px');
        await new Promise(done=>setTimeout(done,360));
        check(Math.abs(toggle.getBoundingClientRect().left-overviewLeftAtRest)<1,
          'Overview jumped or overlapped Right Panel icon after collapse');
        check(Math.abs(content.getBoundingClientRect().width-initiallyContentWidth+344)<2,
          'Overview failed to restore its normal reservation when Right Panel closed: '+
          JSON.stringify({initial:initiallyContentWidth,now:content.getBoundingClientRect().width,
            phase:document.getElementById('hh-host-panel').dataset.panelPhase,
            reserve:getComputedStyle(chat).getPropertyValue('--hh-overview-inline-reserve'),
            shellWidth:getComputedStyle(shell).getPropertyValue('--hh-right-panel-visible-width'),
            pane:chat.getBoundingClientRect().width,inline:shell.style.getPropertyValue('--hh-right-panel-visible-width')}));
        // The failure was a SINGLE FRAME after switching from reserved to
        // overlay: Overview snapped 344 -> 0 before the Right Panel expanded.
        // Sample every Chromium frame while both Host allocations animate.
        shell.style.removeProperty('transition');
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
        check(getComputedStyle(chat).transitionProperty.includes('--hh-overview-inline-reserve'),
          'Overview no longer uses the Host split timing for both directions');
        const trackTransition=async(open)=>{
          const frames=[];
          let listening=true;
          const tick=()=>{
            const state=getComputedStyle(chat),panelStyle=getComputedStyle(shell);
            frames.push({
              content:content.getBoundingClientRect().width,
              reserve:parseFloat(state.getPropertyValue('--hh-overview-inline-reserve')),
              right:parseFloat(panelStyle.getPropertyValue('--hh-right-panel-visible-width')),
              overviewLeft:toggle.getBoundingClientRect().left,
              chatRight:chat.getBoundingClientRect().right,
              overviewRight:toggle.getBoundingClientRect().right,
              buttonGap:rightButton.getBoundingClientRect().left-toggle.getBoundingClientRect().right,
            });
            if(listening)requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          const rightPanel=document.getElementById('hh-host-panel');
          rightPanel.dataset.panelPhase=open?'ready':'closed';
          rightPanel.dataset.shellOpen=String(open);
          shell.style.setProperty('--hh-right-panel-visible-width',open?'430px':'0px');
          await new Promise(done=>setTimeout(done,440));
          listening=false;
          check(frames.length>=5,'Chromium did not render the transition frames');
          return frames;
        };
        const baseline=content.getBoundingClientRect().width;
        const opening=await trackTransition(true);
        const insideChat=(frame)=>Math.abs(frame.chatRight-frame.overviewRight
          -Math.max(12,54-frame.right))<2 && frame.buttonGap>=8;
        check(opening.every(insideChat),
          'Overview escaped ChatContainer or hit Right Panel icon during opening: '+JSON.stringify(opening));
        check(opening.some(frame=>frame.right>15&&frame.right<415),
          'Right Panel did not animate across intermediate frames');
        check(opening.some(frame=>frame.reserve>20&&frame.reserve<325),
          'Overview reserve jumped instead of animating');
        check(Math.max(...opening.map(frame=>frame.content))<=baseline+32,
          'One-frame full-width chat flash during Right Panel opening: '+JSON.stringify(opening));
        check(opening.at(-1).reserve<2,'Overview kept a content reservation after Right Panel opened');
        const closing=await trackTransition(false);
        check(closing.every(insideChat),
          'Overview escaped ChatContainer or hit Right Panel icon during closing: '+JSON.stringify(closing));
        check(closing.some(frame=>frame.reserve>20&&frame.reserve<325),
          'Overview reserve jumped when closing Right Panel');
        check(Math.max(...closing.map(frame=>frame.content))<=baseline+32,
          'One-frame full-width chat flash during Right Panel closing: '+JSON.stringify(closing));
        check(Math.abs(closing.at(-1).reserve-344)<2,
          'Overview did not smoothly recover its 344px reserve after closing');
        // Rapid reversal must continue from the current opacity and reserved
        // width, not flash a full-width chat frame or recreate the popup.
        const samePopup=popup;
        toggle.click();
        await new Promise(done=>setTimeout(done,85));
        const halfway={opacity:parseFloat(getComputedStyle(popup).opacity),
          reserve:parseFloat(getComputedStyle(chat).getPropertyValue('--hh-overview-inline-reserve'))};
        check(halfway.opacity>.01&&halfway.opacity<.99&&halfway.reserve>1&&halfway.reserve<343,
          'Overview close skipped animation frames: '+JSON.stringify(halfway));
        toggle.click();
        const reversed={opacity:parseFloat(getComputedStyle(popup).opacity),
          reserve:parseFloat(getComputedStyle(chat).getPropertyValue('--hh-overview-inline-reserve'))};
        check(Math.abs(reversed.opacity-halfway.opacity)<.08&&Math.abs(reversed.reserve-halfway.reserve)<10,
          'Rapid reopening reset the opacity or chat reserve: '+JSON.stringify({halfway,reversed}));
        await new Promise(done=>setTimeout(done,370));
        check(!popup.hidden&&popup===samePopup&&Math.abs(parseFloat(getComputedStyle(popup).opacity)-1)<.01
          && Math.abs(parseFloat(getComputedStyle(chat).getPropertyValue('--hh-overview-inline-reserve'))-344)<2,
          'Overview did not recover smoothly from a rapid close/reopen');
      }
      check(!popup.querySelector('[data-extension-id]'),'uninstalled entry displayed');
      entries=entries.map(entry=>({...entry,installed:true}));await ui.refreshCatalog(true);
      const row=id=>popup.querySelector('[data-extension-id="'+id+'"]');
      check(row('alpha').textContent.includes('Thay đổi') &&
        row('beta').textContent.includes('Hoạt động'),'Extension-owned Vietnamese labels are not used');
      if (!${domOnly}) {
        for (const id of ['alpha','beta']) {
          const label=row(id).querySelector(':scope > span:not(.hh-overview-summary)');
          check(getComputedStyle(label).color==='rgb(245, 245, 245)',
            'Overview extension label must be near-white: '+id);
        }
      }
      check(row('alpha').textContent.includes('Chưa sẵn sàng'),'missing not-ready message');
      language.set('en');
      check(row('alpha').textContent.includes('Changes') && row('beta').textContent.includes('Activity'),
        'Host did not select extension-registered English labels');
      check(row('alpha').textContent.includes('Not ready — click to open'),
        'Host pending-state text did not switch language');
      language.set('vi');
      check(!row('alpha').textContent.includes('+0'),'fabricated zero');
      if (!${domOnly}) {
        for (const selector of [':scope', ':scope > span:not(.hh-overview-summary)', '.hh-overview-summary']) {
          const element=selector===':scope' ? row('alpha') : row('alpha').querySelector(selector);
          check(getComputedStyle(element).fontSize==='13.5px',
            'Overview extension label/status must use 13.5px: '+selector);
        }
      }
      row('alpha').click();await until(()=>window.publishers.alpha,'activation did not mount existing view');
      check(!popup.hidden,'Opening an extension unexpectedly closed Overview');
      row('alpha').click();
      check(calls.filter(c=>c.method==='open').length===1,
        'Clicking an active Overview entry reopened instead of closing the Right Panel');
      row('alpha').click();
      await until(()=>window.mounts.length===1,'Overview toggle recreated the retained view');
      window.publishers.alpha({state:'ready',kind:'diff',additions:225155,deletions:30637,detail:'feature · branch · main'});
      check(row('alpha').textContent.includes('+225,155 -30,637'),'formatted diff summary missing');
      if (!${domOnly}) {
        const stats=row('alpha').querySelector('.hh-overview-summary');
        for (const element of [stats, stats.querySelector('.hh-overview-add'),
            stats.querySelector('.hh-overview-delete')])
          check(getComputedStyle(element).fontSize==='13.5px','Overview diff numbers must use 13.5px');
        check(getComputedStyle(stats.querySelector('.hh-overview-add')).color==='rgb(53, 237, 130)',
          'Overview addition color must match hovered Edit Tool green');
        check(getComputedStyle(stats.querySelector('.hh-overview-delete')).color==='rgb(255, 100, 112)',
          'Overview deletion color must match hovered Edit Tool red');
      }
      const before=calls.filter(c=>c.method==='open').length;
      window.dispatchEvent(new Event('hh:extension-collapse'));
      row('alpha').click();await pause();
      check(calls.filter(c=>c.method==='open').length===before,'Overview reopened a second retained Git instance');
      check(window.mounts.length===1 && window.disposals.length===0,'collapse changed lifecycle');
      await ui.openInstalled('beta');
      check(window.owner.isRetained('alpha'),'alpha not parked');
      window.publishers.alpha({state:'loading',message:'Switching repository'});
      check(!row('alpha').textContent.includes('+225'),'old counts survived loading');
      window.publishers.alpha({state:'unavailable',message:'Repository hiện tại không được quản lý bằng Git.',
        localizations:{vi:'Repository hiện tại không được quản lý bằng Git.',en:'The current repository is not managed by Git.'}});
      check(row('alpha').textContent.includes('không được quản lý bằng Git'),'non-Git missing');
      language.set('en');
      check(row('alpha').textContent.includes('not managed by Git'),
        'Extension-owned status translation did not update without a new publish');
      language.set('vi');
      check(!row('alpha').textContent.includes('+0'),'non-Git fabricated zero');
      if (!${domOnly}) check(getComputedStyle(row('alpha').querySelector('.hh-overview-summary')).fontSize==='13.5px',
        'Overview unavailable status text must use 13.5px');
      window.publishers.beta({state:'ready',kind:'text',text:'<b>safe text</b>'});
      check(row('beta').textContent.includes('<b>safe text</b>')&&!row('beta').querySelector('b'),'summary HTML executed');
      let rejected=false;try{window.publishers.alpha({state:'ready',kind:'diff',additions:-1,deletions:0})}catch(e){rejected=e.operation==='publish_overview'}
      check(rejected,'invalid summary accepted');
      await ui.openInstalled('alpha');
      check(window.mounts.join(',')==='alpha,beta','restore remounted retained view');
      window.publishers.alpha({state:'ready',kind:'diff',additions:9,deletions:2});
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));check(!popup.hidden,'Escape closed Overview instead of its toggle');
      document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));check(!popup.hidden,'Outside click closed Overview');
      toggle.click();check(popup.hidden && toggle.getAttribute('aria-expanded')==='false','Icon did not close Overview');
      toggle.click();check(!popup.hidden && toggle.getAttribute('aria-expanded')==='true','Icon did not reopen Overview');
      const stale=window.publishers.alpha;
      entries=entries.filter(entry=>entry.id!=='alpha');await ui.refreshCatalog(true);
      check(!row('alpha'),'removed contribution survived');
      stale({state:'ready',kind:'diff',additions:999,deletions:999});
      check(window.owner.overviewSummary('alpha')===undefined,'disposed callback restored stale summary');
      entries=entries.map(entry=>({...entry,installed:false}));await ui.refreshCatalog(true);
      check(!row('beta')&&!window.owner.isRetained('beta'),'uninstalled retained contribution survived');
      if (!${domOnly}) check(getComputedStyle(popup.querySelector('.hh-overview-notice')).fontSize==='13.5px',
        'Overview empty-state notice must use 13.5px');
      check(errors.length===0,'unexpected errors: '+JSON.stringify(errors));
      entries=[{id:'alpha',name:'alpha',description:'',version:'1',icon:'git',location:'Right Panel',view:'right.panel',capability:'panel.alpha',installed:true,overview:spec('alpha')}];
      await ui.refreshCatalog(true);await ui.openInstalled('alpha');
      window.publishers.alpha({state:'ready',kind:'diff',additions:225155,deletions:30637});
      if (!${domOnly}) {
        const bounds=popup.getBoundingClientRect();
        const topmost=document.elementFromPoint(bounds.left+bounds.width/2,bounds.top+bounds.height/2);
        check(!popup.hidden && bounds.width>250 && bounds.height>50
          && (topmost===popup || popup.contains(topmost)),
          'Final Overview became hidden or occluded: '+JSON.stringify({
            hidden:popup.hidden,rect:{x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height},
            topmost:topmost?.tagName,className:topmost?.className,
          }));
        // Regression for a narrow center panel: the previous implementation
        // globally subtracted 344px from every transcript row and produced the
        // user's thin reading column even though the box is only near the top.
        const narrowWidth=860;
        window.resizeTo(narrowWidth, 790);
        await new Promise(done=>setTimeout(done,80));
        const narrowedTranscript=transcript.getBoundingClientRect();
        const narrowedContent=content.getBoundingClientRect();
        const narrowBox=popup.getBoundingClientRect();
        check(narrowBox.width>=300 && popup.scrollWidth<=popup.clientWidth+2,
          'Overview became a skinny horizontal-scroll box in a narrow chat window');
        check(Math.abs(chat.getBoundingClientRect().right-narrowBox.right-12)<1,
          'Overview lost its 12px right inset in a narrow chat window');
        const delta=narrowedTranscript.width-narrowedContent.width;
        check(Math.abs(delta-(initiallyTranscript.width-initiallyContentWidth)-344)<2,
          'Overview no longer shrinks the narrow-window reading column: '+JSON.stringify({
            delta,width:narrowedTranscript.width,content:narrowedContent.width,
          }));
        check(Math.abs(chat.getBoundingClientRect().width-composer.getBoundingClientRect().width-344)<2,
          'Overview no longer shrinks the narrow-window composer');
      }
      // Switching conversations remounts ChatContainer and its Overview
      // anchor. The Host-owned popup's open/closed state must outlive that
      // temporary DOM slot; only clicking the Overview toggle can close it.
      const switchConversation=(id)=>{
        const previousChat=document.querySelector('.hh-chat-container');
        detachOverview();
        check(!previousChat.hasAttribute('data-host-overview-open'),
          'Detached conversation retained the Overview width allocation');
        const nextChat=previousChat.cloneNode(true);
        nextChat.dataset.conversationId=id;
        previousChat.replaceWith(nextChat);
        detachOverview=panel.attach('anchor');
        return nextChat;
      };
      let switchedChat=switchConversation('conversation-b');
      check(!popup.hidden && toggle.getAttribute('aria-expanded')==='true' &&
        toggle.getAttribute('aria-pressed')==='true','Switching conversations closed Overview');
      check(popup.parentElement===switchedChat &&
        switchedChat.dataset.hostOverviewOpen==='true','Overview did not rebind its open layout');
      check(switchedChat.querySelector('#hh-overview-toggle')===toggle &&
        switchedChat.querySelector('#hh-overview-panel')===popup,
        'Switching conversations recreated Overview instead of preserving its Host instance');
      check(popup.querySelector('[data-extension-id="alpha"]')?.textContent.includes('+225,155'),
        'Switching conversations dropped the retained Overview summary');
      if (!${domOnly}) {
        check(getComputedStyle(switchedChat).transitionProperty==='none',
          'Rebinding an open Overview replays the opening transition');
        const expectedReserve=parseFloat(getComputedStyle(switchedChat)
          .getPropertyValue('--hh-overview-inline-reserve'));
        check(Math.abs(expectedReserve-344)<2 &&
          Math.abs(parseFloat(getComputedStyle(popup).opacity)-1)<.01,
          'Rebound Overview did not immediately start in its open state');
        for (let frame=0;frame<8;frame++) {
          await new Promise(done=>requestAnimationFrame(done));
          const reserve=parseFloat(getComputedStyle(switchedChat)
            .getPropertyValue('--hh-overview-inline-reserve'));
          check(Math.abs(reserve-expectedReserve)<2 &&
            Math.abs(parseFloat(getComputedStyle(popup).opacity)-1)<.01,
            'Switching conversations replayed the Overview opening animation: frame '+frame);
        }
        check(!switchedChat.hasAttribute('data-host-overview-restoring') &&
          getComputedStyle(switchedChat).transitionProperty.includes('--hh-overview-inline-reserve'),
          'Overview transition did not recover after conversation rebinding');
        const width=switchedChat.querySelector('.chat-transcript').getBoundingClientRect().width;
        const inner=switchedChat.querySelector('.transcript-inner').getBoundingClientRect().width;
        const reserve=parseFloat(getComputedStyle(switchedChat).getPropertyValue('--hh-overview-inline-reserve'));
        check(Math.abs(width-inner-reserve-(initiallyTranscript.width-initiallyContentWidth))<3,
          'Overview lost the content reservation on the next conversation: '+
          JSON.stringify({width,inner,reserve,phase:document.getElementById('hh-host-panel').dataset.shellOpen}));
      }
      toggle.click();
      check(popup.hidden && switchedChat.dataset.hostOverviewOpen==='false',
        'User cannot close Overview after a conversation switch');
      switchedChat=switchConversation('conversation-c');
      check(popup.hidden && toggle.getAttribute('aria-pressed')==='false' &&
        switchedChat.dataset.hostOverviewOpen==='false',
        'Switching conversations reopened a user-closed Overview');
      toggle.click();
      check(!popup.hidden && switchedChat.dataset.hostOverviewOpen==='true',
        'User cannot reopen Overview on the next conversation');
      const previousResults={opens:calls.filter(c=>c.method==='open').length,
        mounts:[...window.mounts],disposals:[...window.disposals]};
      // Exercise the actual Overview -> workspace -> Host tabs path while
      // an independent extension is already active. No extension-name branch.
      entries=[...entries,{id:'gamma',name:'gamma',description:'',version:'1',icon:'file',
        location:'Right Panel',view:'right.panel',capability:'panel.gamma',installed:true,
        tabMode:'independent',switchLifecycle:'dispose',overview:spec('gamma')}];
      await ui.refreshCatalog(true);
      row('gamma').click();
      await until(()=>window.mounts.includes('gamma'),'Overview did not open independent extension');
      await until(()=>document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent.includes('gamma'),
        'Overview did not select the first independent tab');
      const first=document.querySelector('.hh-extension-tab[data-active="true"]').dataset.tabKey;
      window.dispatchEvent(new CustomEvent('hh:extension-tab-metadata',{detail:{
        extensionId:'gamma',tabKey:Number(first),title:'first.ts'}}));
      row('gamma').click();
      await until(()=>document.querySelector('.hh-extension-tab[data-active="true"]')?.dataset.tabKey!==first,
        'Second Overview activation reused the current independent tab');
      const second=document.querySelector('.hh-extension-tab[data-active="true"]').dataset.tabKey;
      check(document.querySelector('.hh-extension-tab[data-tab-key="'+first+'"]')?.textContent.includes('first.ts'),
        'Overview erased the earlier independent tab');
      check(second!==first && document.querySelectorAll('.hh-extension-tab').length>=2,
        'Overview failed to add a new independent tab');
      check(window.mounts.filter(id=>id==='gamma').length===1,
        'Overview remounted the entire extension instead of opening a keyed page');
      document.querySelector('.hh-extension-tab[data-tab-key="'+first+'"] .hh-extension-tab-select').click();
      check(document.querySelector('.hh-extension-tab[data-active="true"]')?.dataset.tabKey===first,
        'Earlier independent tab cannot be restored after Overview opening');
      window.testCleanup=()=>{panel.dispose();ui.dispose();window.owner.clear();window.owner.disposeRetained()};
      return previousResults;
    })()`)
    assert.equal(result.opens, 3)
    assert.deepEqual(Array.from(result.mounts), ["alpha", "beta", "alpha"])
    assert.deepEqual(Array.from(result.disposals), ["alpha", "beta"])
    mkdirSync(join(root, ".verify-audit"), { recursive: true })
    if (!domOnly) writeFileSync(join(root, ".verify-audit/overview-panel.png"), (await win.webContents.capturePage()).toPNG())
    await win.webContents.executeJavaScript("window.testCleanup()")
    console.log((domOnly ? "DOM emulator (no geometry): " : "Chromium: ") + "PASS Host-owned compact Overview inside Chat Workspace, transcript/composer content displaced without moving scrollbar, icon-only toggle, SVG fill, extension lifecycle, non-Git, uninstall, stale callback")
  } finally { win?.destroy(); await new Promise(done=>server.close(done)) }
}
void run().then(()=>app.quit(),cause=>{console.error(cause);app.exit(1)})
