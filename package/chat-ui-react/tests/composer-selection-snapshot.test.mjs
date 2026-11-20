import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("Composer publishes its unsent model and permissions without initiating a Send", () => {
  const code = [
    'import { Window } from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import { createElement, act } from "react"',
    'import { ChatComposer } from "./src/presentation/chat_container/composer.public.tsx"',
    'import * as choices from "../composer-selection-core/src/index.ts"',
    'const win = new Window()',
    'globalThis.window=win;globalThis.document=win.document;globalThis.navigator=win.navigator',
    'globalThis.Node=win.Node;globalThis.Element=win.Element;globalThis.HTMLElement=win.HTMLElement',
    'globalThis.HTMLButtonElement=win.HTMLButtonElement',
    'globalThis.getComputedStyle=win.getComputedStyle.bind(win)',
    'globalThis.requestAnimationFrame=win.requestAnimationFrame.bind(win)',
    'globalThis.cancelAnimationFrame=win.cancelAnimationFrame.bind(win)',
    'globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const container=win.document.createElement("main");win.document.body.append(container)',
    'const root=createRoot(container)',
    'const snapshots=[];const sends=[]',
    'const props={',
    '  selectionCore:choices,',
    '  composerItems:[',
    '    {kind:"model",id:"model_id",label:"Model",models:[',
    '      {model_id:"alpha",name:"Alpha",provider:"fixture",context_limit:8000},',
    '      {model_id:"beta",name:"Beta",provider:"fixture",context_limit:16000}]},',
    '    {id:"access",label:"Network",placement:"permission",options:[',
    '      {label:"Off",value:"none"},{label:"On",value:"internet"}]}],',
    '  inputBuffer:{push(input){sends.push(input);return true}},',
    '  onComposerSelectionSnapshot(items){snapshots.push(items)}',
    '}',
    'await act(async()=>root.render(createElement(ChatComposer,props)))',
    'const initial=snapshots.at(-1)',
    'await act(async()=>container.querySelector(".chat-composer__model").click())',
    'for(let i=0;i<30&&!container.querySelector(\'[data-model-id="beta"]\');i++)',
    '  await act(async()=>Bun.sleep(10))',
    'const beta=container.querySelector(\'[data-model-id="beta"]\')',
    'if(!beta)throw Error("Beta model option unavailable")',
    'await act(async()=>beta.click())',
    'const updated=snapshots.at(-1)',
    'await act(async()=>root.unmount())',
    'process.stdout.write(JSON.stringify({initial,updated,sends:sends.length}))',
    'await win.happyDOM.close()',
  ].join("\n")
  const output = spawnSync("bun", ["-e", code], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", windowsHide: true, timeout: 30000,
  })
  assert.equal(output.status, 0, output.stderr || output.error?.message)
  const actual = JSON.parse(output.stdout)
  assert.deepEqual({ model: actual.initial.model_id, access: actual.initial.access }, {
    model: "alpha", access: "none",
  })
  assert.equal(actual.updated.model_id, "beta")
  assert.equal(actual.updated.access, "none")
  assert.equal(actual.sends, 0)
})
