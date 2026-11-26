import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { spawn, spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

/** Render the actual ChatContainer instead of reconstructing a mock DOM.
 * This catches regressions in the top-level transcript row and nested
 * ToolGroupScroll ownership that pure grouping tests cannot see. */
function renderStatusBoundaries() {
  const program = [
    'import { createElement } from "react"',
    'import { renderToStaticMarkup } from "react-dom/server"',
    'import { ChatContainer } from "./dist/presentation/chat_container/container.public.js"',
    'const parent=(id,statusMessage)=>({type:"tool",id,callId:id,name:"execute_reason",payload:{statusMessage}})',
    'const child=(id,n)=>({type:"tool",id:`${id}-child-${n}`,callId:`${id}/child/${n}`,name:"read",payload:{reads:[{filePath:`src/${n}.ts`}],files:[{filePath:`src/${n}.ts`,output:"ok"}]}})',
    'const msg=(type,id,content)=>({type,id,content})',
    'const render=(rows)=>renderToStaticMarkup(createElement(ChatContainer,{selectionCore:{},composerComponent:()=>null,renderBuffer:{snapshot:()=>rows,subscribe:()=>()=>{}},inputBuffer:{push(){}},showHeader:false}))',
    'const mixed=render([msg("user","first-user","First user"),msg("thinking","thinking","Thinking"),parent("a","Checking files"),child("a",1),parent("b","Checking files"),child("b",2),parent("c","Running tests"),child("c",3),child("old",4),msg("reply","reply","First reply"),parent("d","Checking other files"),child("d",5),msg("user","next-user","Next user")])',
    'const symmetric=render([msg("reply","before","Reply before"),parent("sa","Checking files"),child("sa",1),parent("sb","Running tests"),child("sb",2),msg("reply","after","Reply after")])',
    'const first=render([msg("user","first-user","First user"),parent("first","Inspecting"),child("first",0),msg("reply","first-reply","Reply")])',
    'const orphan=render([msg("thinking","orphan-thinking","Thinking"),parent("orphan","Rejected"),msg("reply","orphan-reply","Reply")])',
    'const legacy=render([msg("thinking","legacy-thinking","Thinking"),child("historic",0),msg("reply","legacy-reply","Reply")])',
    'const spacing=render([parent("spacing","Checking files"),child("spacing",1),child("spacing",2),msg("reply","spacing-reply","Reply"),child("legacy",1),child("legacy",2)])',
    'const err={type:"error",id:"error-row",sendId:"send",error:{source:"chat_workspace",operation:"chat_request",type:"protocol_error",message:"Invalid renderer command",data:[],causes:[]}}',
    'const errorRun=render([msg("reply","before-error","Before"),parent("err-a","Inspect backend configuration"),child("err-a",1),err,parent("err-b","Investigate renderer command contract"),child("err-b",2),msg("reply","after-error","After")])',
    'const errorOnly=render([err])',
    'const controls=render([parent("control-a","Inspect"),child("control-a",1),{type:"tool",id:"retry",name:"retry",payload:{status:"running",attempt:1,maximum:3,turnId:"t"}},err,{type:"tool",id:"cancel",name:"cancel",payload:{status:"completed"}}])',
    'const summary=(id,status,finish)=>({type:"tool",id,name:"summary",payload:{status},lifecycle:{status,startedAtMs:1000,...(finish===undefined?{}:{finishedAtMs:finish})}})',
    'const summaries=render([parent("sum-a","Inspect"),child("sum-a",1),summary("summary-running","running"),{type:"tool",id:"sum-retry",name:"retry",payload:{status:"completed",attempt:1,maximum:3,turnId:"t"}},summary("summary-done","completed",4500),{type:"tool",id:"sum-cancel",name:"cancel",payload:{status:"completed"}},summary("summary-failed","failed",3000)])',
    'const summaryOnly=render([summary("summary-only","completed",4000)])',
    'console.log(JSON.stringify({mixed,symmetric,first,orphan,legacy,errorRun,errorOnly,controls,summaries,summaryOnly,spacing}))',
    'process.exit(0)',
  ].join("\n")
  const result = spawnSync("bun", ["-e", program], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  return JSON.parse(result.stdout.trim())
}

test("a continuous stream of repeated/new statuses and legacy tools has one outer boundary", () => {
  const { mixed, first, orphan, legacy } = renderStatusBoundaries()
  const outer = /class="transcript-row transcript-row--tool transcript-row--ai-bubble-group execute-status-tool-run" data-row-id="([^"]+)"/g
  assert.deepEqual([...mixed.matchAll(outer)].map(match => match[1]), ["a", "d"],
    "The AI reply separates two tool runs; many statuses/tools inside a run do not")
  assert.equal((mixed.match(/class="execute-reason-branch"/g) ?? []).length, 3,
    "A and B share one status, C has its own, D belongs to a different tool run")
  assert.match(mixed, /data-execute-status-message="Checking files" data-execute-parent-count="2"/)
  assert.equal((mixed.match(/class="transcript-row transcript-row--tool transcript-row--ai-bubble-group tool-group"/g) ?? []).length, 4,
    "Two statuses, one legacy tool segment, and one status after the reply each own a scroller")
  assert.ok(/data-row-id="first-user" class="transcript-row transcript-row--user[^"]*"[\s\S]*execute-status-tool-run/.test(first),
    "The user row and first status run must be adjacent top-level transcript siblings")
  assert.match(orphan, /orphan-thinking/)
  assert.doesNotMatch(orphan, /execute-status-tool-run|execute-reason-run|class="transcript-row transcript-row--tool transcript-row--ai-bubble-group tool-group"/,
    "Rejected parent without a child cannot create an empty boundary")
  assert.doesNotMatch(legacy, /execute-status-tool-run/,
    "Fully legacy runs retain the original single ToolGroupScroll boundary")
  assert.equal((legacy.match(/class="transcript-row transcript-row--tool transcript-row--ai-bubble-group tool-group"/g) ?? []).length, 1)
})

test("demo Error is a peer of the Goal branches within one outer timeline", () => {
  const { errorRun, errorOnly } = renderStatusBoundaries()
  assert.equal((errorRun.match(/class="execute-reason-run"/g) ?? []).length, 1)
  assert.equal((errorRun.match(/class="execute-status-tool-run"|ai-bubble-group execute-status-tool-run"/g) ?? []).length, 1)
  assert.equal((errorRun.match(/class="execute-reason-branch"/g) ?? []).length, 2)
  assert.equal((errorRun.match(/class="execute-reason-branch send-error-branch"/g) ?? []).length, 1)
  assert.match(errorRun, /Inspect backend configuration[\s\S]*Invalid renderer command[\s\S]*Investigate renderer command contract/)
  assert.match(errorRun, /class="shell-tool__copy send-error-copy"/)
  assert.match(errorRun, /class="send-error-chevron" viewBox="0 0 24 24"/)
  assert.match(errorRun, /class="execute-reason-label send-error-label" aria-expanded="false"/)
  assert.match(errorRun, /class="send-error-bubble" hidden=""/)
  assert.match(errorOnly, /class="execute-reason-branch send-error-branch"/)
  assert.doesNotMatch(errorOnly, /tool-group__statistics/)
})

test("Cancel and Retry use the same timeline as Goal and Error, without a divider", () => {
  const {controls}=renderStatusBoundaries()
  assert.equal((controls.match(/class="execute-reason-run"/g)??[]).length,1)
  assert.match(controls,/class="execute-reason-branch session-control-branch retry-tool" data-status="running" data-row-id="retry"/)
  assert.match(controls,/class="execute-reason-branch session-control-branch cancel-tool" data-status="completed" data-row-id="cancel"/)
  assert.match(controls,/Inspect[\s\S]*data-row-id="retry"[\s\S]*Invalid renderer command[\s\S]*data-row-id="cancel"/)
  assert.doesNotMatch(controls,/cancel-tool__line|tool-group__statistics/)
  const css=readFileSync(new URL("../src/presentation/tools/cancel/styles.css",import.meta.url),"utf8")
  assert.doesNotMatch(css,/border-top|::before|::after/)
})

test("Summary is a distinct status marker, preserves lifecycle duration and chronology", () => {
  const {summaries,summaryOnly}=renderStatusBoundaries()
  assert.equal((summaries.match(/class="execute-reason-run"/g)??[]).length,1)
  assert.match(summaries,/class="execute-reason-branch session-control-branch compaction-tool" data-status="running" data-row-id="summary-running"/)
  assert.match(summaries,/data-row-id="summary-running"[\s\S]*data-tool-icon="layers-3"[\s\S]*data-row-id="sum-retry"[\s\S]*data-row-id="summary-done"[\s\S]*\(3s\)[\s\S]*data-row-id="sum-cancel"[\s\S]*data-status="failed" data-row-id="summary-failed"[\s\S]*\(2s\)/)
  assert.equal((summaries.match(/data-tool-icon="layers-3"/g)??[]).length,3)
  assert.match(summaryOnly,/session-control-branch compaction-tool" data-status="finish" data-row-id="summary-only"/)
  assert.doesNotMatch(summaryOnly,/tool-group__statistics|class="tool-row|<button/)
})

test("status run alone owns the tool-to-AI boundary and nested scrollers are compact", () => {
  const css = readFileSync(new URL(
    "../src/presentation/chat_container/tool_group_spacing.css", import.meta.url,
  ), "utf8")
  const bubble = readFileSync(new URL(
    "../src/presentation/chat_container/bubble_group_spacing.css", import.meta.url,
  ), "utf8")
  assert.match(css, /--tool-group-boundary-gap:\s*12px/)
  assert.match(css, /\.execute-status-tool-run\s*\{[^}]*padding-bottom:\s*var\(--tool-group-boundary-gap\)/s,
    "The whole run, not individual statuses, owns the 12px trailing boundary")
  assert.match(css, /\.execute-status-tool-run \.tool-group\s*\{[^}]*padding-bottom:\s*0;/s,
    "Child ToolGroupScroll (including legacy mixed segments) cannot add another boundary")
  assert.match(css, /\.execute-reason-branch\s*\{[^}]*margin-bottom:\s*0;/s)
  assert.match(css, /\.execute-reason-branch:not\(:last-child\)\s*\{\s*margin-bottom:\s*13px;/,
    "Distinct statuses retain intentional section separation with zero trailing margin")
  assert.match(css, /\.execute-status-tool-run > \.execute-reason-run:first-child\s*\{[^}]*padding-top:\s*0;/s,
    "The first Execute status must not add an extra top inset over the previous reply")
  assert.match(css, /\.execute-status-tool-run > \.execute-reason-run:first-child > \.execute-reason-branch:first-child \.execute-reason-label\s*\{[^}]*padding-top:\s*0;/s,
    "Only the first status label loses its redundant top inset")
  assert.match(css, /\.transcript-row--thinking:has\(\+ \.transcript-row--tool\)/)
  assert.match(css, /\.transcript-row--reply:has\(\+ \.transcript-row--tool\)/)
  assert.match(bubble, /\.transcript-row--user-bubble-group:has\(\+ \.transcript-row--ai-bubble-group\)/)
  assert.match(bubble, /\.transcript-row--ai-bubble-group:has\(\+ \.transcript-row--user-bubble-group\)/)
})

test("Chromium computes one boundary for mixed multi-status runs, including AI and user edges", {
  timeout: 20_000,
}, async t => {
  const chrome = [process.env.HH_CHROMIUM_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
  ].find(path => path && existsSync(path))
  if (!chrome) { t.skip("Chromium not installed"); return }
  const dir = await mkdtemp(join(tmpdir(), "hh-execute-status-boundary-"))
  const css = ["styles.css", "theme.css", "bubble_group_spacing.css", "tool_group_spacing.css",
    "../tools/styles.css", "../tools/shell/styles.css", "../tools/summary/styles.css", "text_appearance.css"]
    .map(name => `<link rel="stylesheet" href="${new URL("../dist/presentation/chat_container/" + name, import.meta.url).href}">`)
    .join("") + `<style>#appearance-test .hh-chat-container {
      --chat-tool-color: #3264c8; --chat-tool-font: monospace;
    }</style>`
  const fixture = join(dir, "transcript.html")
  const html = renderStatusBoundaries()
  await writeFile(fixture, `<!doctype html><html><head>${css}</head><body>${html.mixed}<section id="symmetry">${html.symmetric}</section><section id="appearance-test">${html.first}</section><section id="error-demo">${html.errorRun}</section><section id="summary-demo">${html.summaries}</section><section id="summary-only">${html.summaryOnly}</section><section id="child-spacing">${html.spacing}</section></body></html>`)
  const child = spawn(chrome, ["--headless=new", "--no-sandbox", "--no-first-run", "--disable-gpu",
    "--disable-extensions", "--remote-debugging-port=0", "--allow-file-access-from-files",
    `--user-data-dir=${dir}`, pathToFileURL(fixture).href], { stdio: "ignore", windowsHide: true })
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  let ws
  try {
    let port
    for (let i = 0; i < 70; i++) {
      try { port = (await readFile(join(dir, "DevToolsActivePort"), "utf8")).split("\n")[0]; break }
      catch { await sleep(100) }
    }
    assert.ok(port, "Chromium debugging port was not created")
    let page
    for (let i = 0; i < 50; i++) {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      page = pages.find(entry => entry.type === "page" && entry.url.includes("transcript.html"))
      if (page) break
      await sleep(100)
    }
    assert.ok(page, "Chromium transcript fixture did not open")
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", reject, { once: true })
    })
    let nextId = 0
    const pending = new Map()
    ws.addEventListener("message", event => {
      const response = JSON.parse(event.data)
      if (!pending.has(response.id)) return
      pending.get(response.id)(response)
      pending.delete(response.id)
    })
    const evaluate = expression => new Promise(resolve => {
      const id = ++nextId
      pending.set(id, resolve)
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate",
        params: { expression, returnByValue: true } }))
    }).then(response => response.result?.result?.value)
    for (let i = 0; i < 40 && await evaluate("document.readyState") !== "complete"; i++)
      await sleep(100)
    await t.test("Restored statuses followed by Execute or reply start visually collapsed", async () => {
      const actual = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('#symmetry .execute-reason-branch')].map(branch=>({
        expanded:branch.querySelector('.execute-reason-label').getAttribute('aria-expanded'),
        display:getComputedStyle(branch.querySelector('.execute-reason-children')).display
      })))`))
      assert.deepEqual(actual, [{expanded:"false",display:"none"},{expanded:"false",display:"none"}])
    })
    // The static SSR fixture has no React handlers. Open the statuses explicitly
    // for the existing expanded-layout geometry assertions below.
    await evaluate(`(()=>{for(const label of document.querySelectorAll('#symmetry .execute-reason-label')){
      label.setAttribute('aria-expanded','true')
      document.getElementById(label.getAttribute('aria-controls')).hidden=false
    }})()`)
    await t.test("Adjacent child tools have 3px spacing inside Execute and legacy groups, without trailing padding", async () => {
      const actual = JSON.parse(await evaluate(`JSON.stringify([...document.querySelectorAll('#child-spacing .tool-group__content')].map(group=>[...group.children].map(row=>getComputedStyle(row).paddingBottom)))`))
      assert.deepEqual(actual, [["3px", "0px"], ["3px", "0px"]])
    })
    await t.test("Summary, Cancel and Retry share the same label and icon axis", async () => {
      const actual = JSON.parse(await evaluate(`JSON.stringify((()=>{
        const root=document.getElementById('summary-demo')
        const get=s=>root.querySelector(s)
        const labels=[...root.querySelectorAll('.execute-reason-branch > .execute-reason-label')]
        const markers=[...root.querySelectorAll('.execute-reason-marker')].map(e=>{const r=e.getBoundingClientRect();return r.left+r.width/2})
        const running=get('[data-row-id="summary-running"] .compaction-tool__title')
        const done=get('[data-row-id="summary-done"] .compaction-tool__title')
        const failed=get('[data-row-id="summary-failed"] .compaction-tool__title')
        const font=e=>{const s=getComputedStyle(e);return [s.fontFamily,s.fontSize,s.fontWeight,s.lineHeight]}
        const only=document.querySelector('#summary-only .execute-reason-run')
        const heights=labels.slice(1).map(e=>e.getBoundingClientRect().height)
        return {sameFont:labels.every(e=>JSON.stringify(font(e))===JSON.stringify(font(labels[0]))),
          normalWeight:labels.every(e=>getComputedStyle(e).fontWeight==='400'),
          sameAxis:Math.max(...markers)-Math.min(...markers)<0.01,
          sameHeight:Math.max(...heights)-Math.min(...heights)<0.01,
          icon:get('[data-row-id="summary-running"] [data-tool-icon]').dataset.toolIcon,
          running:getComputedStyle(running,'::after').animationName,
          done:getComputedStyle(done,'::after').animationName,
          failed:getComputedStyle(failed,'::after').animationName,
          onlyRail:getComputedStyle(only,'::before').display,
          nestedSummary:root.querySelectorAll('.tool-group .compaction-tool').length}
      })())`))
      assert.deepEqual(actual,{sameFont:true,normalWeight:true,sameAxis:true,sameHeight:true,icon:"layers-3",running:"compaction-title-scan",
        done:"none",failed:"none",onlyRail:"none",nestedSummary:0})
    })
    await t.test("Error follows the demo's Goal typography, marker geometry, rail and Terminal copy", async () => {
      const actual = JSON.parse(await evaluate(`JSON.stringify((()=>{
        const root=document.getElementById('error-demo'),get=s=>root.querySelector(s),style=s=>getComputedStyle(get(s))
        const goal=style('.execute-reason-branch:not(.send-error-branch) .execute-reason-label')
        const error=style('.send-error-label'),marker=style('.send-error-marker')
        const copy=style('.send-error-copy'),rail=getComputedStyle(get('.execute-reason-run'),'::before')
        const pre=style('.send-error-bubble pre')
        const run=get('.execute-reason-run'),railX=run.getBoundingClientRect().left+parseFloat(rail.left)+parseFloat(rail.width)/2
        const svg=get('.send-error-marker svg'),circleCenter=new DOMPoint(5.5,6.5).matrixTransform(svg.getScreenCTM()).x
        const markerBox=get('.execute-reason-branch:not(.send-error-branch) .execute-reason-marker').getBoundingClientRect()
        return {sameFont:error.fontFamily===goal.fontFamily&&error.fontSize===goal.fontSize&&error.fontWeight===goal.fontWeight,
          fontSize:error.fontSize,weight:error.fontWeight,markerWidth:marker.width,markerTop:marker.top,
          markerColor:marker.color,rail:rail.display,railTop:rail.top,
          chevronWidth:style('.send-error-chevron').width,copyWidth:copy.width,copyVisibility:copy.visibility,
          copyOpacity:copy.opacity,preFont:pre.fontSize,preMaxHeight:pre.maxHeight,
          headerPadding:error.paddingTop,railAligned:Math.abs(railX-circleCenter)<0.01&&Math.abs(railX-markerBox.left-markerBox.width/2)<0.01,
          collapsed:get('.send-error-label').getAttribute('aria-expanded')==='false'&&style('.send-error-bubble').display==='none',
          chevronTransform:style('.send-error-chevron').transform}
      })())`))
      assert.deepEqual(actual,{sameFont:true,fontSize:"14.5px",weight:"400",markerWidth:"18px",
        markerTop:"11.2375px",markerColor:"rgb(217, 139, 139)",rail:"block",railTop:"15px",
        chevronWidth:"14px",copyWidth:"26px",copyVisibility:"hidden",copyOpacity:"0",preFont:"12px",preMaxHeight:"240px",headerPadding:"9px",
        railAligned:true,collapsed:true,chevronTransform:"none"})
    })
    const values = JSON.parse(await evaluate(`JSON.stringify((()=>{
      const root = document.body.firstElementChild
      const all = selector => [...root.querySelectorAll(selector)]
      const one = selector => root.querySelector(selector)
      const bottom = element => getComputedStyle(element).paddingBottom
      const status = all('.execute-reason-branch')
      return {
        userToAi: bottom(one('[data-row-id="first-user"]')),
        thinkingToTools: bottom(one('[data-row-id="thinking"]')),
        toolToReply: bottom(all('.execute-status-tool-run')[0]),
        replyToTools: bottom(one('[data-row-id="reply"]')),
        toolToUser: bottom(all('.execute-status-tool-run')[1]),
        nested: all('.execute-status-tool-run .tool-group').map(bottom),
        statusMargins: status.map(element => getComputedStyle(element).marginBottom),
        outerCount: all('.execute-status-tool-run').length
      }
    })())`))
    const visual = JSON.parse(await evaluate(`JSON.stringify((()=>{
      const root=document.getElementById('symmetry'),get=s=>root.querySelector(s)
      const before=get('[data-row-id="before"] .message.assistant')
      const after=get('[data-row-id="after"] .message.assistant')
      const run=get('.execute-status-tool-run')
      const label=get('.execute-reason-label')
      const heading=[...root.querySelectorAll('.tool-header')].at(-1)
      const textRect=element=>{const walker=document.createTreeWalker(element,NodeFilter.SHOW_TEXT);let last;while(walker.nextNode()){if(walker.currentNode.textContent.trim())last=walker.currentNode};if(!last)return element.getBoundingClientRect();const range=document.createRange();range.selectNodeContents(last);return range.getBoundingClientRect()}
      const b=before.getBoundingClientRect(),a=after.getBoundingClientRect(),l=label.getBoundingClientRect(),h=heading.getBoundingClientRect(),lt=textRect(label),ht=textRect(heading)
      const marker=get('.execute-reason-marker').getBoundingClientRect()
      const runBefore=get('.execute-reason-run')
      return {replyBottom:b.bottom,runTop:run.getBoundingClientRect().top,runBottom:run.getBoundingClientRect().bottom,statusTop:l.top,statusTextTop:lt.top,lastToolBottom:h.bottom,lastToolTextBottom:ht.bottom,afterTop:a.top,topBoxGap:l.top-b.bottom,topTextGap:lt.top-b.bottom,bottomBoxGap:a.top-h.bottom,bottomTextGap:a.top-ht.bottom,firstRunPadding:getComputedStyle(runBefore).paddingTop,firstLabelPadding:getComputedStyle(label).paddingTop,markerGap:marker.top-lt.top,railTop:getComputedStyle(runBefore,'::before').top}
    })())`))
    await t.test("Expanded status run retains the original symmetric boundaries", () => {
      assert.equal(visual.firstRunPadding, "0px")
      assert.equal(visual.firstLabelPadding, "0px")
      assert.equal(visual.topBoxGap, visual.bottomBoxGap,
        "Reply → first status box and last tool → reply must have equal physical spacing")
      assert.ok(Math.abs(visual.topTextGap - visual.bottomTextGap) <= 1,
        `Visible text must be symmetric (top ${visual.topTextGap}px, bottom ${visual.bottomTextGap}px)`)
      assert.equal(visual.topTextGap, 13,
        "The real reply → first status text gap must match the established 13px last-tool → reply gap")
      assert.ok(Math.abs(visual.markerGap) <= 4,
        `Goal marker must stay aligned with the first status label (offset ${visual.markerGap}px)`)
      assert.equal(visual.railTop, "27.4875px")
    })
    await t.test("Collapsed final Goal has the same visible boundary as the first Goal", async () => {
      const collapsed = JSON.parse(await evaluate(`JSON.stringify((()=>{
        const root=document.getElementById('symmetry')
        const labels=[...root.querySelectorAll('.execute-reason-label')]
        for(const label of labels){
          label.setAttribute('aria-expanded','false')
          document.getElementById(label.getAttribute('aria-controls')).hidden=true
        }
        const before=root.querySelector('[data-row-id="before"] .message.assistant')
        const after=root.querySelector('[data-row-id="after"] .message.assistant')
        const textRect=element=>{const range=document.createRange();range.selectNodeContents(element);return range.getBoundingClientRect()}
        const first=labels[0],last=labels.at(-1)
        const result={top: textRect(first).top-before.getBoundingClientRect().bottom,
          bottom:after.getBoundingClientRect().top-textRect(last).bottom,
          firstBottom:getComputedStyle(first).paddingBottom,lastBottom:getComputedStyle(last).paddingBottom}
        last.style.paddingBottom='9px'
        result.originalBottom=after.getBoundingClientRect().top-textRect(last).bottom
        last.style.removeProperty('padding-bottom')
        return result
      })())`))
      assert.equal(collapsed.firstBottom, "9px", "Internal status spacing is unchanged")
      assert.equal(collapsed.lastBottom, "0px")
      assert.ok(Math.abs(collapsed.top-collapsed.bottom)<=1,
        `Collapsed boundaries differ: ${JSON.stringify(collapsed)}`)
      assert.ok(Math.abs(collapsed.originalBottom-collapsed.bottom-9)<=0.1)
      t.diagnostic(JSON.stringify(collapsed))
    })
    const statusAppearance = JSON.parse(await evaluate(`JSON.stringify((()=>{
      const root = document.getElementById('appearance-test')
      const label = getComputedStyle(root.querySelector('.execute-reason-label'))
      const marker = getComputedStyle(root.querySelector('.execute-reason-marker'))
      const child = getComputedStyle(root.querySelector('.tool-title'))
      return { labelColor: label.color, labelFont: label.fontFamily,
        markerColor: marker.color, childColor: child.color, childFont: child.fontFamily }
    })())`))
    assert.deepEqual(statusAppearance, {
      labelColor: "rgb(50, 100, 200)", labelFont: "monospace",
      markerColor: "rgb(50, 100, 200)", childColor: "rgb(50, 100, 200)", childFont: "monospace",
    }, "Execute status text and Goal must honor Personalization's Tool font/color in WebContents")
    assert.deepEqual(values, {
      userToAi: "8px", thinkingToTools: "12px", toolToReply: "12px",
      replyToTools: "12px", toolToUser: "36px",
      nested: ["0px", "0px", "0px", "0px"],
      statusMargins: ["13px", "0px", "0px"],
      outerCount: 2,
    })
  } finally {
    ws?.close()
    child.kill()
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
})
