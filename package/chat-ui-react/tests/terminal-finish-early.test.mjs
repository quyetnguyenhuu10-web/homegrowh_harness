import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

function runBun(script) {
  const run = spawnSync("bun", ["-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", windowsHide: true, timeout: 30000,
  })
  assert.equal(run.status, 0, run.stderr || run.error?.message)
  return JSON.parse(run.stdout)
}

test("finish early sends the exact native ID, tool call identity and optional message once", () => {
  const result = runBun([
    'import {Window} from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import {createElement, act} from "react"',

    'import {TerminalFinishEarly} from "./dist/presentation/tools/terminal/render_terminal.js"',
    'import {setLocale} from "./dist/i18n/locale.public.js"',
    'const win = new Window()',
    'globalThis.window=win; globalThis.document=win.document',
    'globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'setLocale("vi")',
    'const host = win.document.createElement("main")',
    'win.document.body.append(host)',
    'const root=createRoot(host)',
    'const calls=[]',
    'const requests={push(request){calls.push(request); return Promise.resolve()}}',
    'await act(async()=>{root.render(createElement(TerminalFinishEarly, {terminalId:"term-native-42",correlation:{toolCallId:"call-native-01",sendId:"send-01"},requests}))})',
    'const trigger=host.querySelector(".terminal-finish-early__trigger")',
    'await act(async()=>trigger.click())',
    'const input=win.document.querySelector(".terminal-finish-early__message")',
    'const setter=Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype,"value").set',
    'await act(async()=>{setter.call(input,"Stop here, inspect partial build");input.dispatchEvent(new win.Event("input",{bubbles:true}));input.dispatchEvent(new win.Event("change",{bubbles:true}))})',
    'const button=win.document.querySelector(".terminal-finish-early__submit")',
    'await act(async()=>{button.click();button.click(); await Promise.resolve();await Promise.resolve()})',
    'const icon=trigger.querySelector("svg").outerHTML',
    'const saved=win.document.querySelector(".terminal-finish-early__saved")?.textContent',
    'await act(async()=>win.document.querySelector(".terminal-finish-early__close").click())',
    'await act(async()=>trigger.click())',
    'const result={calls,accepted:trigger.getAttribute("aria-label"),icon,saved,viewAgain:win.document.querySelector(".terminal-finish-early__saved")?.textContent}',
    'await act(async()=>root.unmount())',
    'process.stdout.write(JSON.stringify(result))',
    'process.exit(0)',
  ].join("\n"))
  assert.equal(result.calls.length, 1)
  assert.deepEqual(result.calls[0], {
    type: "finish_early", terminalId: "term-native-42",
    toolCallId: "call-native-01", sendId: "send-01",
    message: "Stop here, inspect partial build",
  })
  assert.match(result.accepted, /Xem thông điệp đã gửi/)
  assert.match(result.icon, /M12 11h\.01/)
  assert.equal(result.saved, "Stop here, inspect partial build")
  assert.equal(result.viewAgain, "Stop here, inspect partial build")
})

test("native state rejection locks the control and exposes the actual reason", () => {
  const result = runBun([
    'import {Window} from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import {createElement,act} from "react"',

    'import {TerminalFinishEarly} from "./dist/presentation/tools/terminal/render_terminal.js"',
    'const win=new Window()',
    'globalThis.window=win;globalThis.document=win.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const host=win.document.createElement("main");win.document.body.append(host)',
    'const root=createRoot(host)',
    'const requests={push(){throw new Error("Terminal already completed")}}',
    'await act(async()=>root.render(createElement(TerminalFinishEarly,{terminalId:"term-a",correlation:{toolCallId:"call-a"},requests})))',
    'await act(async()=>host.querySelector(".terminal-finish-early__trigger").click())',
    'const button=win.document.querySelector(".terminal-finish-early__submit")',
    'await act(async()=>{button.click();await Promise.resolve();await Promise.resolve()})',
    'await act(async()=>win.document.querySelector(".terminal-finish-early__why").click())',
    'const result={disabled:button.disabled,reason:win.document.querySelector(".terminal-finish-early__reason")?.textContent}',
    'await act(async()=>root.unmount())',
    'process.stdout.write(JSON.stringify(result))',
    'process.exit(0)',
  ].join("\n"))
  assert.equal(result.disabled, true)
  assert.match(result.reason, /Terminal already completed/)
})

test("open modal disables confirmation when the native result gets delivered, with a clickable yellow reason icon", () => {
  const result = runBun([
    'import {Window} from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import {createElement, act} from "react"',
    'import {TerminalFinishEarly} from "./dist/presentation/tools/terminal/render_terminal.js"',
    'const win = new Window();globalThis.window=win;globalThis.document=win.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const host=win.document.createElement("main");win.document.body.append(host)',
    'const root=createRoot(host);const calls=[]',
    'const props={terminalId:"term-1",correlation:{toolCallId:"call-1"},requests:{push(request){calls.push(request)}}}',
    'await act(async()=>root.render(createElement(TerminalFinishEarly,props)))',
    'await act(async()=>host.querySelector(".terminal-finish-early__trigger").click())',
    'const before=win.document.querySelector(".terminal-finish-early__submit").disabled',
    'await act(async()=>root.render(createElement(TerminalFinishEarly,{...props,unavailableReason:"Result already delivered to the model"})))',
    'const iconHidden=host.querySelector(".terminal-finish-early__trigger")===null',
    'const modalStillOpen=!!win.document.querySelector(".terminal-finish-early__dialog")',
    'const submit=win.document.querySelector(".terminal-finish-early__submit")',
    'const textarea=win.document.querySelector(".terminal-finish-early__message")',
    'const info=win.document.querySelector(".terminal-finish-early__why")',
    'const beforeReason=win.document.querySelector(".terminal-finish-early__reason")',
    'await act(async()=>info.click()); await act(async()=>submit.click())',
    'const reasonAfter=win.document.querySelector(".terminal-finish-early__reason")?.textContent',
    'await act(async()=>win.document.querySelector(".terminal-finish-early__close").click())',
    'const result={before,iconHidden,modalStillOpen,disabled:submit.disabled,textDisabled:textarea.disabled,hasInfo:!!info,reasonBefore:!!beforeReason,reasonAfter,modalClosed:win.document.querySelector(".terminal-finish-early__dialog")===null,iconStillHidden:host.querySelector(".terminal-finish-early__trigger")===null,calls}',
    'await act(async()=>root.unmount());process.stdout.write(JSON.stringify(result));process.exit(0)',
  ].join("\n"))
  assert.equal(result.before, false)
  assert.equal(result.iconHidden, true)
  assert.equal(result.modalStillOpen, true)
  assert.equal(result.disabled, true)
  assert.equal(result.textDisabled, true)
  assert.equal(result.hasInfo, true)
  assert.equal(result.reasonBefore, false)
  assert.equal(result.reasonAfter, "Result already delivered to the model")
  assert.equal(result.modalClosed, true)
  assert.equal(result.iconStillHidden, true)
  assert.deepEqual(result.calls, [])
})

test("only eligible commands show a feedback button, directly before the trailing chevron without a reserved slot", () => {
  const result = runBun([
    'import {Window} from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import {createElement,act} from "react"',
    'import {TerminalFinishEarly,terminal} from "./dist/presentation/tools/terminal/render_terminal.js"',
    'const win=new Window();globalThis.window=win;globalThis.document=win.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const host=win.document.createElement("main");win.document.body.append(host);const root=createRoot(host)',
    'const requests={push(){throw Error("Unexpected request")}}',
    'const payload={action:"run",arguments:{command:"echo hi",terminalId:"term-1",pty:false},result:{terminalId:"term-1",pty:false},success:true,status:"completed",earlyFinishPendingResult:false,finishEarly:{toolCallId:"call-1"}}',
    'await act(async()=>root.render(terminal(payload,requests)))',
    'const names=()=>Array.from(host.querySelector(".terminal-run-tool__header").children).map(el=>el.className)',
    'const complete={trigger:!!host.querySelector(".terminal-finish-early__trigger"),children:names(),dialog:!!win.document.querySelector(".terminal-finish-early__dialog")}',
    'await act(async()=>root.render(terminal({...payload,status:"running",stream:{ansiBase64:"",completed:false}},requests)))',
    'const deliveredWhileRunning=host.querySelector(".terminal-finish-early__trigger")===null',
    'await act(async()=>root.render(terminal({...payload,result:null,status:"running",earlyFinishPendingResult:true},requests)))',
    'const eligible={children:names(),trigger:!!host.querySelector(".terminal-finish-early__trigger"),chevronLast:host.querySelector(".terminal-run-tool__header").lastElementChild.matches(".terminal-run-tool__disclosure")}',
    'const result={complete,deliveredWhileRunning,eligible}',
    'await act(async()=>root.unmount());process.stdout.write(JSON.stringify(result));process.exit(0)',
  ].join("\n"))
  assert.deepEqual(result, {
    complete: { trigger: false,
      children: ["tool-header shell-tool__summary", "terminal-run-tool__disclosure"], dialog: false },
    deliveredWhileRunning: true,
    eligible: { trigger: true, chevronLast: true,
      children: ["tool-header shell-tool__summary", "terminal-finish-early__trigger", "terminal-run-tool__disclosure"] },
  })
})

test("historical stopped-by-user result restores the three-dot message icon and saved content", () => {
  const result = runBun([
    'import {Window} from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import {createElement,act} from "react"',
    'import {TerminalFinishEarly} from "./dist/presentation/tools/terminal/render_terminal.js"',
    'const win=new Window();globalThis.window=win;globalThis.document=win.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const host=win.document.createElement("main");win.document.body.append(host);const root=createRoot(host)',
    'await act(async()=>root.render(createElement(TerminalFinishEarly,{terminalId:"term-done",delivered:true,deliveredMessage:"Partial build accepted"})))',
    'const trigger=host.querySelector(".terminal-finish-early__trigger")',
    'await act(async()=>trigger.click())',
    'const result={label:trigger.getAttribute("aria-label"),saved:win.document.querySelector(".terminal-finish-early__saved")?.textContent,canEdit:!!win.document.querySelector("textarea"),canSubmit:!!win.document.querySelector(".terminal-finish-early__submit")}',
    'await act(async()=>root.unmount());process.stdout.write(JSON.stringify(result));process.exit(0)',
  ].join("\n"))
  assert.match(result.label, /Xem thông điệp đã gửi/)
  assert.equal(result.saved, "Partial build accepted")
  assert.equal(result.canEdit, false)
  assert.equal(result.canSubmit, false)
})

test("SDK enables finish requests only for running PTY=false commands while retaining the icon after completion", () => {
  const source = readFileSync(new URL("../src/presentation/tools/terminal/render_terminal.tsx", import.meta.url), "utf8")
  const row = readFileSync(new URL("../src/presentation/chat_container/container.public.tsx", import.meta.url), "utf8")
  assert.match(source, /payload\.status !== "running"/)
  assert.match(source, /payload\.arguments\.pty === false \|\| result\.pty === false/)
  assert.match(source, /payload\.stream\?\.completed === true/)
  assert.match(source, /payload\.earlyFinishPendingResult === false/)
  assert.match(source, /!requests \|\| !payload\.finishEarly\?\.toolCallId/)
  assert.match(source, /isPipeRun && <TerminalFinishEarly/)
  assert.match(row, /item\.name === "TerminalRun" && item\.callId/)
  assert.match(source, /finishEarly: payload\.finishEarly/)
  const css = readFileSync(new URL("../src/presentation/tools/terminal/styles.css", import.meta.url), "utf8")
  assert.match(css, /terminal-finish-early__submit:hover:not\(:disabled\)/)
})

test("TerminalRun split rows keep active native indices while result is still pending", () => {
  const result = runBun([
    'import {expandReadToolRows} from "./dist/presentation/chat_container/tool_group_scroll.js"',
    'const base={type:"tool",id:"call-row",name:"TerminalRun",callId:"call-5",lifecycle:{status:"running",startedAtMs:1},payload:{action:"run",arguments:{commands:["build","test"],pty:false},result:null,success:false,status:"running",nativeCommands:[{index:1,terminalId:"term-b"},{index:0,terminalId:"term-a"}]}}',
    'const running=expandReadToolRows([base]).map(r=>({id:r.payload.arguments.terminalId,phase:r.lifecycle.status,mayFinish:r.payload.earlyFinishPendingResult}))',
    'const terminalResult={batch:true,pty:false,commands:[{command:"build",status:"running",terminalId:"term-a"},{command:"test",status:"running",terminalId:"term-b"}]}',
    'const delivered=expandReadToolRows([{...base,payload:{...base.payload,result:terminalResult,success:true}}]).map(r=>r.payload.earlyFinishPendingResult)',
    'process.stdout.write(JSON.stringify({running,delivered}))',
  ].join("\n"))
  assert.deepEqual(result.running, [
    { id: "term-a", phase: "running", mayFinish: true },
    { id: "term-b", phase: "running", mayFinish: true },
  ])
  assert.deepEqual(result.delivered, [false, false],
    "once the original tool result exists, no UI command may mutate it")
})

test("live native preview retains finish control even though the display result is synthetic", () => {
  const result = runBun([
    'import {expandReadToolRows} from "./dist/presentation/chat_container/tool_group_scroll.js"',
    'import {terminalBatchCommands} from "./dist/presentation/tools/terminal/render_terminal.js"',
    'const pending={type:"tool",id:"row",name:"TerminalRun",callId:"tool-a",sendId:"send-a",lifecycle:{status:"running",startedAtMs:Date.now()},payload:{action:"run",arguments:{commands:["bad command","long command"],pty:false},result:{batch:true,pty:false,status:"running"},success:false,status:"running",earlyFinishPendingResult:true,nativeCommands:[null,{index:1,terminalId:"term-allocated"}],streams:[{index:1,terminalId:"term-allocated",ansiBase64:"",completed:false}]}}',
    'const rows=expandReadToolRows([pending])',
    'const views=terminalBatchCommands(pending.payload)',
    'const states=rows.map(row=>({terminalId:row.payload.arguments.terminalId??null, pending:row.payload.earlyFinishPendingResult, phase:row.lifecycle.status, status:row.payload.status, result:row.payload.result}))',
    'const actualResult={batch:true,pty:false,commands:[{terminalId:"term-initial",status:"exited",running:false},{terminalId:"term-allocated",status:"running",running:true}]}',
    'const delivered=expandReadToolRows([{...pending,payload:{...pending.payload,result:actualResult,earlyFinishPendingResult:undefined,success:true}}]).map(row=>row.payload.earlyFinishPendingResult)',
    'process.stdout.write(JSON.stringify({states,views:views.map(v=>v.terminalId),delivered}))',
    'process.exit(0)',
  ].join("\n"))
  assert.deepEqual(result.states.map(row => row.terminalId), [null, "term-allocated"])
  assert.deepEqual(result.views, ["", "term-allocated"])
  assert.equal(result.states[1].pending, true, "in-flight preview must enable finish early")
  assert.equal(result.states[1].phase, "running")
  assert.equal(result.states[1].status, "running")
  assert.deepEqual(result.delivered, [false,false],
    "the action must disappear after the original model tool result is delivered")
})

test("terminal PTY=false feedback modal leaves the application visible behind it", () => {
  const css = readFileSync(new URL("../src/presentation/tools/terminal/styles.css", import.meta.url), "utf8")
  const backdrop = css.match(/\.terminal-finish-early__portal \.terminal-finish-early__backdrop\s*\{([^}]*)\}/)?.[1]
  assert.ok(backdrop, "feedback dialog must keep its dedicated click-to-dismiss overlay")
  assert.match(backdrop, /background:\s*transparent\s*;/)
  assert.doesNotMatch(backdrop, /rgba?\([^;]*\)|backdrop-filter|opacity\s*:/)
  assert.match(css, /\.hh-chat-container\.terminal-finish-early__portal\s*\{[^}]*position:\s*fixed/)
  assert.match(css, /\.hh-chat-container\.terminal-finish-early__portal\s*\{[^}]*background:\s*transparent\s*;/)
  assert.match(css, /\.terminal-finish-early__portal \.terminal-finish-early__dialog\s*\{[^}]*background:\s*#252525/)
})

test("TerminalRun disclosure stays next to the command instead of at the far right", () => {
  const css = readFileSync(new URL("../src/presentation/tools/terminal/styles.css", import.meta.url), "utf8")
  const header = css.match(/\.hh-chat-container \.terminal-run-tool__header\s*\{([^}]*)\}/)?.[1]
  const disclosure = css.match(/\.hh-chat-container \.terminal-run-tool__disclosure\s*\{([^}]*)\}/)?.[1]
  assert.ok(header && disclosure)
  assert.match(header, /display:\s*flex/)
  assert.match(disclosure, /margin-left:\s*2px/)
  assert.doesNotMatch(disclosure, /margin-left:\s*auto/)
})
