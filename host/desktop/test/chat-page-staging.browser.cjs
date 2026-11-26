/* Real Chromium test: synchronous two-edge snapshot, hidden page setup and DOM promotion. */
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const root = path.resolve(__dirname, "../../..")

if (!process.versions.electron) {
  const { spawnSync } = require("node:child_process")
  const audit = path.join(root, ".verify-audit")
  fs.mkdirSync(audit, { recursive: true })
  const directory = fs.mkdtempSync(path.join(audit, "chat-page-staging-"))
  try {
    const source = path.join(root, "tests/desktop-renderer/test/support/composed_chat_container.ts").replaceAll("\\", "/")
    const presentation = path.join(root, "workspace-frontend/src/ui/presentation.public.ts").replaceAll("\\", "/")
    const errorBoundary = process.argv.includes("--error-boundary")
    const toolBoundary = process.argv.includes("--tool-boundary") || errorBoundary
    const toolTail = process.argv.includes("--tool-tail")
    const newestFollow = process.argv.includes("--newest-follow")
    fs.writeFileSync(path.join(directory, "fixture.tsx"), [
      'import { createElement } from "react"',
      'import { createRoot } from "react-dom/client"',
      'import { ChatContainer } from '+JSON.stringify(source),
      'import { createChatRenderBuffer, selectionCore } from '+JSON.stringify(presentation),
      'const initial=Array.from({length:50},(_,i)=>({id:"row-"+i,type:"reply",content:"Row "+i+" Historical content ".repeat(14)}))',
      ...(errorBoundary ? ['initial[0]={id:"row-0",type:"error",sendId:"send-0",error:{source:"fixture",operation:"send",type:"system_error",message:"Historical send failure",data:[],causes:[]}}']
        : toolBoundary ? ['initial[0]={id:"row-0",type:"tool",name:"read",payload:{filePath:"fixture.ts",offset:0,limit:3,output:"Read test output"}}'] : []),
      ...(!toolBoundary ? ['initial[0]={id:"row-0",type:"thinking",content:"Expanded thinking content. ".repeat(250),seconds:11}'] : []),
      ...(toolTail ? ['initial[37]={id:"row-37",type:"tool",name:"read",payload:{filePath:"fixture.ts",offset:0,limit:3,output:"Read test output"}}'] : []),
      'const buffer=createChatRenderBuffer(initial)',
      'const requests=[]',
      'window.probe={buffer,requests,initial}',
      'const render=()=>createElement(ChatContainer,{renderBuffer:buffer, selectionCore, inputBuffer:{push(){}},',
      'requestBuffer:{push:request=>{ requests.push(request); if(window.probe.inlineReply){',
      ' const older=Array.from({length:12},(_,i)=>({id:"older-"+i,type:"reply",',
      ' content:"Older "+i+" Historical content ".repeat(14)}));',
      ' buffer.batch([{type:"prepend",items:older},{type:"trim_end",count:12}],"older",',
      ' {requestId:request.requestId,hasMore:true,hasOlder:true,hasNewer:true})',
      '} }},scrollMode:"tui",transcriptLoading:false,composerItems:[]})',
      'createRoot(document.getElementById("root")).render(render())',
    ].join("\n"))
    const built = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import {createRequire} from "node:module"; import {browserReactPeers} from "./plugins/chat-workspace/scripts/react-peers.ts"; const {build}=createRequire(new URL("./host/desktop/package.json",import.meta.url))("esbuild"); await build({entryPoints:[${JSON.stringify(path.join(directory,"fixture.tsx"))}],outdir:${JSON.stringify(directory)},bundle:true,platform:"browser",format:"esm",target:"chrome130",plugins:[browserReactPeers],loader:{".woff":"file",".woff2":"file",".ttf":"file",".svg":"file",".png":"file"},define:{"process.env.NODE_ENV":JSON.stringify("production")}})`],
      { cwd: root, encoding: "utf8", windowsHide: true })
    assert.equal(built.status, 0, built.stdout + built.stderr)
    fs.writeFileSync(path.join(directory, "index.html"), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./fixture.css"><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script type="module" src="./fixture.js"></script></body></html>')
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    const outcome = spawnSync(require("electron"), [__filename, directory, ...process.argv.slice(2)], {
      cwd: root, env, windowsHide: true, stdio: "inherit", timeout: 45000,
    })
    if (outcome.error) throw outcome.error
    process.exitCode = outcome.status ?? 1
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
} else {
  const { app, BrowserWindow } = require("electron")
  app.commandLine.appendSwitch("disable-gpu")
  ;(async () => {
    await app.whenReady()
    const skeletonOnly = process.argv.includes("--skeleton-only")
    const toolBoundary = process.argv.includes("--tool-boundary") || process.argv.includes("--error-boundary")
    const toolTail = process.argv.includes("--tool-tail")
    const newestFollow = process.argv.includes("--newest-follow")
    const win = new BrowserWindow({ show: false, width: 1040, height: 760,
      webPreferences: { backgroundThrottling: false } })
    try {
      win.webContents.on("console-message", event => { if(event.level >= 2) console.error("PAGE", event.message) })
      await win.loadFile(path.join(process.argv[2], "index.html"))
      const result = await win.webContents.executeJavaScript(`(async () => {
        const debug=[]
        const originalDebug=console.debug
        console.debug=(...parts)=>{ if(String(parts[0]).startsWith("[chat-page")
          || String(parts[0]).startsWith("[chat-follow-probe]"))
          debug.push(parts.map(part=>typeof part==="object"?JSON.stringify(part):String(part)).join(" "))
          originalDebug(...parts)}
        const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
        const wait=async(predicate,why)=>{
          const until=performance.now()+6500
          while(performance.now()<until){if(predicate())return;await new Promise(r=>setTimeout(r,25))}
          throw Error(why+" "+JSON.stringify({phase:document.querySelector(".chat-transcript-region")?.dataset.pagePhase,
            requests:window.probe?.requests,panes:document.querySelectorAll(".chat-transcript").length,
            diagnostics:window.probeDiagnostics?.()}))}
        const active=()=>document.querySelector(".chat-transcript:not(.chat-transcript--staged)")
        // Each synthetic wheel represents a completed gesture. Opt out of
        // its interpolation only during dispatch; keep the actual CSS
        // media preference unchanged for the skeleton animation assertions.
        const wheel=(node,deltaY)=>{
          const originalMatchMedia=window.matchMedia;
          window.matchMedia=query=>query==="(prefers-reduced-motion: reduce)"
            ? {matches:true}:originalMatchMedia.call(window,query);
          try{node.dispatchEvent(new WheelEvent("wheel",{deltaY,bubbles:true,cancelable:true}))}
          finally{window.matchMedia=originalMatchMedia}
        }
        const visibleRows=node=>[...node.querySelectorAll(".transcript-inner > .transcript-row[data-row-id]")]
        const complete=node=>{
          const viewport=node.getBoundingClientRect(),h=node.clientHeight
          const full=visibleRows(node).map(row=>{const r=row.getBoundingClientRect()
            return {id:row.dataset.rowId,top:r.top-viewport.top,bottom:r.bottom-viewport.top}})
            .filter(r=>r.top>=-0.5&&r.bottom<=h+0.5&&r.bottom>r.top)
          if(full.length<2)throw Error("Missing two fully visible rows: "+JSON.stringify(full))
          return {top:{id:full[0].id,distance:full[0].top},
            bottom:{id:full.at(-1).id,distance:h-full.at(-1).bottom}}
        }
        const coordinate=(node,id,edge)=>{
          const row=visibleRows(node).find(row=>row.dataset.rowId===id)
          if(!row)throw Error("Retained row ID missing: "+id)
          const rect=row.getBoundingClientRect(), viewport=node.getBoundingClientRect()
          return edge==="top"?rect.top-viewport.top:node.clientHeight-(rect.bottom-viewport.top)
        }
        if(${JSON.stringify(toolBoundary)}) {
          await wait(()=>active()&&visibleRows(active()).length===50,"Tool boundary initial rows")
          const original=active()
          wheel(original,-200000)
          await wait(()=>window.probe.requests.length===1,"Tool boundary page request")
          const previous=complete(original)
          const tools=Array.from({length:12},(_,i)=>({
            id:"older-tool-"+i,type:"tool",name:"read",
            payload:{filePath:"fixture.ts",offset:0,limit:3,output:"Read test output"}
          }))
          window.probe.buffer.batch([{type:"prepend",items:tools},{type:"trim_end",count:12}],"older",
            {requestId:window.probe.requests[0].requestId,hasMore:true,hasOlder:true,hasNewer:true})
          await wait(()=>["received","committed"].includes(
            document.querySelector(".chat-transcript-region")?.dataset.pagePhase),
            "Tool boundary staged response")
          const staged=()=>document.querySelector(".chat-transcript--staged")
          await new Promise(resolve=>setTimeout(resolve,900))
          const done=active()!==original
          const current=active()
          return {done,oldId:previous.top.id,oldVisible:visibleRows(original).map(r=>r.dataset.rowId).slice(0,8),
            stagedIds:staged()?visibleRows(staged()).map(r=>r.dataset.rowId).slice(0,8):[],
            phase:document.querySelector(".chat-transcript-region")?.dataset.pagePhase,
            previous,oldTop:original.scrollTop,stagedTop:staged()?.scrollTop,
            oldRemoved:!original.isConnected,
            newTopError:done?Math.abs(previous.top.distance-coordinate(current,previous.top.id,"top")):null,
            newBottomError:done?Math.abs(previous.bottom.distance-coordinate(current,previous.bottom.id,"bottom")):null}
        }
        await wait(()=>active()&&visibleRows(active()).length===50,"Initial rows")
        const node=active()
        await wait(()=>node.querySelector(".chat-thinking__summary[aria-expanded=true]"),
          "Thinking disclosure is missing")
        node.querySelector(".chat-thinking__summary").click()
        await wait(()=>node.querySelector(".chat-thinking__summary[aria-expanded=false]"),
          "Could not collapse the existing thinking row")
        wheel(node,-200000)
        await wait(()=>window.probe.requests.length===1,"Page request")
        await wait(()=>node.querySelector(".chat-page-transaction[data-phase=requested] .chat-page-transaction__skeleton"),
          "Skeleton must appear inside the original pane when a page is requested")
        const oldRows=visibleRows(node)
        const saved=complete(node)
        const oldTop=node.scrollTop
        const skeleton=node.querySelector(".chat-page-transaction__skeleton")
        const skeletonLines=skeleton?.querySelectorAll(".chat-page-transaction__line")
        if(skeletonLines?.length!==3
          || getComputedStyle(skeleton).animationName!=="chat-page-skeleton-appear"
          || getComputedStyle(skeletonLines[0]).animationName!=="hh-skeleton-pulse")
          throw Error("Original three-line skeleton and animations are missing")
        if(Math.abs(saved.top.distance-coordinate(node,saved.top.id,"top"))>1
          || Math.abs(saved.bottom.distance-coordinate(node,saved.bottom.id,"bottom"))>1)
          throw Error("Showing skeleton displaced the visible row geometry")
        const stageSeen=[]
        const skeletonRetained=[]
        const observe=new MutationObserver(()=>{
          const pane=document.querySelector(".chat-transcript--staged")
          if(pane){
            stageSeen.push(pane)
            const previous=document.querySelector(".chat-transcript:not(.chat-transcript--staged)")
            skeletonRetained.push(!!previous?.querySelector(".chat-page-transaction[data-phase=received] .chat-page-transaction__skeleton")
              && !pane.querySelector(".chat-page-transaction"))
          }
        })
        observe.observe(document.querySelector(".chat-transcript-region"),{childList:true,subtree:true})
        const older=Array.from({length:12},(_,i)=>({id:"older-"+i,type:"reply",
          content:"Older "+i+" Historical content ".repeat(14)}))
        const row20=oldRows.find(row=>row.dataset.rowId==="row-20")
        const previousContent=row20?.textContent
        window.probe.buffer.batch([{type:"prepend",items:older},{type:"trim_end",count:12}],"older",
          {requestId:window.probe.requests[0].requestId,hasMore:true,hasOlder:true,hasNewer:true})
        window.probe.buffer.update("row-20",{id:"row-20",type:"reply",
          content:"Live updated row 20. "+"Historical content ".repeat(14)})
        if(row20?.textContent!==previousContent)
          throw Error("Existing visible page mutated while hidden page was being prepared")
        await wait(()=>document.querySelector(".chat-transcript-region")?.dataset.pagePhase==="committed",
          "Staged page commit did not finish")
        observe.disconnect()
        const current=active()
        if(!stageSeen.length)throw Error("Page committed without hidden staging pane")
        if(!skeletonRetained.every(Boolean))
          throw Error("Old pane skeleton disappeared while the hidden page was preparing")
        if(!stageSeen.some(pane=>pane===current))throw Error("Staged pane was not promoted intact")
        if(current===node || node.isConnected)throw Error("Old page remained mounted")
        if(current.querySelector(".chat-thinking__summary")?.getAttribute("aria-expanded")!=="false")
          throw Error("Staged DOM lost the retained thinking row's collapsed state")
        if(current.querySelector(".chat-page-transaction"))
          throw Error("Old skeleton was carried into the promoted page")
        if(Math.abs(saved.top.distance-coordinate(current,saved.top.id,"top"))>1)
          throw Error("Top nearest complete row moved")
        if(Math.abs(saved.bottom.distance-coordinate(current,saved.bottom.id,"bottom"))>1)
          throw Error("Bottom nearest complete row moved")
        if(document.querySelectorAll(".chat-transcript").length!==1)
          throw Error("Two DOM trees remain after promotion")
        if(oldRows.length!==50 || !oldTop&&oldTop!==0)throw Error("Page was changed before staging")
        // Reverse direction: trim only the distant older page, preserving
        // both visible boundary IDs. The same two-ruler invariant must hold.
        wheel(current,200000)
        await wait(()=>window.probe.requests.length===2,"Newer page request")
        await wait(()=>document.querySelector(".chat-transcript-region")?.dataset.pagePhase==="requested",
          "Newer page requested phase")
        await wait(()=>current.querySelector(".chat-page-transaction[data-direction=newer] .chat-page-transaction__skeleton"),
          "Newer page skeleton is missing from its old visible pane")
        const reverse=complete(current)
        const newer=Array.from({length:12},(_,i)=>
          ${JSON.stringify(toolTail)}
            ? {id:"row-"+(38+i),type:"tool",name:"read",
                payload:{filePath:"fixture.ts",offset:0,limit:3,output:"Read test output"}}
            : {id:"row-"+(38+i),type:"reply",
                content:"Row "+(38+i)+" Historical content ".repeat(14)})
        const stagedReverse=[]
        const retainedReverseSkeleton=[]
        let oldPaneLateScrollSent=false
        const reverseObserver=new MutationObserver(()=>{
          const pane=document.querySelector(".chat-transcript--staged")
          if(pane){
            stagedReverse.push(pane)
            retainedReverseSkeleton.push(!!document.querySelector(
              ".chat-transcript:not(.chat-transcript--staged) .chat-page-transaction[data-phase=received] .chat-page-transaction__skeleton")
              && !pane.querySelector(".chat-page-transaction"))
            // Browser scrollbar/ResizeObserver notifications can arrive after
            // the newest-page receipt but BEFORE the old pane is replaced.
            // That old pane is sitting at its own bottom; it must not enable
            // follow-bottom for the newly loaded, still-unread page.
            if(!oldPaneLateScrollSent){
              oldPaneLateScrollSent=true
              current.dispatchEvent(new Event("scroll",{bubbles:true}))
            }
          }
        })
        reverseObserver.observe(document.querySelector(".chat-transcript-region"),{childList:true,subtree:true})
        window.probe.buffer.batch([{type:"trim_start",count:12},{type:"append",items:newer}],"newer",
          {requestId:window.probe.requests[1].requestId,hasMore:false,hasOlder:true,hasNewer:false})
        window.probeDiagnostics=()=>{
          const old=active(),stage=document.querySelector(".chat-transcript--staged")
          if(!old||!stage)return null
          const ruler=complete(old)
          const stageRows=visibleRows(stage), oldRows=visibleRows(old)
          const measure=(id,edge)=>{
            const row=stageRows.find(r=>r.dataset.rowId===id)
            if(!row)return null
            const box=row.getBoundingClientRect(),viewport=stage.getBoundingClientRect()
            return edge==="top" ? box.top-viewport.top
              :stage.clientHeight-(box.bottom-viewport.top)
          }
          const topMeasure=measure(ruler.top.id,"top"),bottomMeasure=measure(ruler.bottom.id,"bottom")
          return {ruler,topMeasure,bottomMeasure,
            targetTop:topMeasure===null?null:stage.scrollTop+topMeasure-ruler.top.distance,
            targetBottom:bottomMeasure===null?null:stage.scrollTop-ruler.bottom.distance+bottomMeasure,
            stageScrollTop:stage.scrollTop,stageMax:stage.scrollHeight-stage.clientHeight,
            oldScrollTop:old.scrollTop,oldMax:old.scrollHeight-old.clientHeight,
            oldIds:oldRows.map(r=>r.dataset.rowId).slice(-9),
            stageIds:stageRows.map(r=>r.dataset.rowId).slice(-9)}
        }
        await wait(()=>document.querySelector(".chat-transcript-region")?.dataset.pagePhase==="committed",
          "Newer staged page commit")
        reverseObserver.disconnect()
        const reversed=active()
        if(!stagedReverse.some(pane=>pane===reversed) || current.isConnected)
          throw Error("Reverse page did not promote its independent staging pane")
        if(!retainedReverseSkeleton.every(Boolean))
          throw Error("Newer page skeleton disappeared before old pane removal")
        if(Math.abs(reverse.top.distance-coordinate(reversed,reverse.top.id,"top"))>1)
          throw Error("Reverse page top complete row moved")
        if(Math.abs(reverse.bottom.distance-coordinate(reversed,reverse.bottom.id,"bottom"))>1)
          throw Error("Reverse page bottom complete row moved")
        // The response is the newest available page (hasNewer:false), but the
        // user has only reached the end of the PREVIOUS page. Being on page 10
        // must not turn on follow-bottom until the reader actually reaches the
        // end of the new page. Include ResizeObserver and scroll events that
        // arrive AFTER the staged pane is promoted.
        const remainingAfterNewer=reversed.scrollHeight-reversed.clientHeight-reversed.scrollTop
        if(remainingAfterNewer<80)throw Error("Newest page fixture lacks unread rows after the old boundary")
        await new Promise(resolve=>setTimeout(resolve,650))
        const remainingAfterIdle=reversed.scrollHeight-reversed.clientHeight-reversed.scrollTop
        if(remainingAfterIdle<80
          || Math.abs(reverse.top.distance-coordinate(reversed,reverse.top.id,"top"))>1
          || Math.abs(reverse.bottom.distance-coordinate(reversed,reverse.bottom.id,"bottom"))>1)
          throw Error("Loading the newest page enabled follow-bottom without reader input: "+
            JSON.stringify({remainingAfterNewer,remainingAfterIdle,
              originalTop:reverse.top,newTop:coordinate(reversed,reverse.top.id,"top"),
              originalBottom:reverse.bottom,newBottom:coordinate(reversed,reverse.bottom.id,"bottom")}))
        if(!${JSON.stringify(toolTail)}){
          // A live tail may continue to grow after page 10 has mounted. This
          // must not drag the reader away from the page 9/10 boundary.
          const tail=window.probe.buffer.snapshot().find(item=>item.id==="row-49")
          window.probe.buffer.update("row-49",{...tail,
            content:tail.content+" Newest page streaming tail. ".repeat(180)})
          await wait(()=>visibleRows(reversed).find(row=>row.dataset.rowId==="row-49")?.textContent
            ?.includes("Newest page streaming tail."),"Newest page tail update")
          await new Promise(resolve=>setTimeout(resolve,380))
          if(Math.abs(reverse.top.distance-coordinate(reversed,reverse.top.id,"top"))>1
            || Math.abs(reverse.bottom.distance-coordinate(reversed,reverse.bottom.id,"bottom"))>1
            || reversed.scrollHeight-reversed.clientHeight-reversed.scrollTop<80)
            throw Error("Growing the newest page forcibly pinned the old reading position")
        }
        if(${JSON.stringify(newestFollow)}){
          // Once the reader REALLY reaches the last page's physical bottom,
          // ordinary follow-bottom should work again for future tail updates.
          wheel(reversed,200000)
          await wait(()=>reversed.scrollHeight-reversed.clientHeight-reversed.scrollTop<=2,
            "Reader reaches actual latest-page bottom")
          const tail=window.probe.buffer.snapshot().find(item=>item.id==="row-49")
          window.probe.buffer.update("row-49",{...tail,
            content:tail.content+" New content after reader reached bottom. ".repeat(160)})
          await wait(()=>visibleRows(reversed).find(row=>row.dataset.rowId==="row-49")?.textContent
            ?.includes("New content after reader reached bottom."),"New latest tail update")
          await new Promise(resolve=>setTimeout(resolve,400))
          const gap=reversed.scrollHeight-reversed.clientHeight-reversed.scrollTop
          if(gap>2)throw Error("Follow-bottom did not re-arm after reader reached real end: "+
            JSON.stringify({gap,logs:debug.slice(-30)}))
          return {readerRearmedFollowBottom:true,gap}
        }
        if(!visibleRows(reversed).find(row=>row.dataset.rowId==="row-20")?.textContent?.includes("Live updated"))
          throw Error("A content-only update during staging was not carried to the new pane")
        if(${JSON.stringify(skeletonOnly)})return {
          older:{top:saved.top,bottom:saved.bottom,staged:stageSeen.length},
          newer:{top:reverse.top,bottom:reverse.bottom,staged:stagedReverse.length},
          skeletonAnimated:true,
          skeletonHeldUntilOldPaneRemoved:true}
        // A fresh keyboard gesture followed by a physical wheel-to-edge
        // dispatch exercises a synchronous reply while the old DOM is still
        // mounted. Do not assign scrollTop directly: this reader was pinned to
        // bottom, and unowned programmatic changes are intentionally restored.
        reversed.dispatchEvent(new KeyboardEvent("keydown",{key:"PageUp",bubbles:true}))
        window.probe.inlineReply=true
        wheel(reversed,-100000)
        const inlineSnapshot=complete(reversed)
        await wait(()=>window.probe.requests.length===3,"Inline third page request "+JSON.stringify({
          scrollTop:reversed.scrollTop,max:reversed.scrollHeight-reversed.clientHeight,
          phase:document.querySelector(".chat-transcript-region")?.dataset.pagePhase,
          logs:debug.slice(-20)}))
        await wait(()=>active()!==reversed,"Inline page promotion")
        await wait(()=>document.querySelector(".chat-transcript-region")?.dataset.pagePhase==="committed",
          "Inline page commit")
        const inline=active()
        if(inline===reversed || reversed.isConnected)throw Error("Inline page did not promote a new pane")
        if(Math.abs(inlineSnapshot.top.distance-coordinate(inline,inlineSnapshot.top.id,"top"))>1
          || Math.abs(inlineSnapshot.bottom.distance-coordinate(inline,inlineSnapshot.bottom.id,"bottom"))>1)
          throw Error("Synchronous response displaced a saved viewport boundary")
        return {older:{top:saved.top,bottom:saved.bottom,staged:stageSeen.length},
          newer:{top:reverse.top,bottom:reverse.bottom,staged:stagedReverse.length},
          inline:{top:inlineSnapshot.top,bottom:inlineSnapshot.bottom},
          newScrollTop:inline.scrollTop,oldScrollTop:oldTop}
      })()`)
      if (toolBoundary) assert.equal(result.done,true,"Tool-boundary page must promote without reverse scroll: "+JSON.stringify(result))
      else if (newestFollow) assert.equal(result.readerRearmedFollowBottom,true)
      else assert.ok(result.older.staged && result.newer.staged)
      if (toolBoundary) {
        assert.equal(result.oldRemoved,true,"Old tool pane remains mounted after promotion")
        assert.ok(result.newTopError<=1 && result.newBottomError<=1,
          "Tool boundary must preserve both viewport edges: "+JSON.stringify(result))
      }
      console.log(skeletonOnly ? "CHAT_PAGE_SKELETON_PASS" : "CHAT_PAGE_STAGING_PASS", JSON.stringify(result))
    } finally { win.destroy() }
  })().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
}
