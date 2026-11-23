import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("Composer forwards permission field/value without deciding backend policy", () => {
  const code = [
    'import { Window } from "../../host/desktop/node_modules/happy-dom/lib/index.js"',
    'import { createElement, act } from "react"',
    'import { ChatComposer } from "./src/presentation/chat_container/composer.public.tsx"',
    'import * as selection from "../composer-selection-core/src/index.ts"',
    'const win=new Window()',
    'globalThis.window=win;globalThis.document=win.document;globalThis.navigator=win.navigator',
    'globalThis.Node=win.Node;globalThis.Element=win.Element;globalThis.HTMLElement=win.HTMLElement',
    'globalThis.HTMLButtonElement=win.HTMLButtonElement',
    'globalThis.getComputedStyle=win.getComputedStyle.bind(win)',
    'globalThis.requestAnimationFrame=win.requestAnimationFrame.bind(win)',
    'globalThis.cancelAnimationFrame=win.cancelAnimationFrame.bind(win)',
    'globalThis.IS_REACT_ACT_ENVIRONMENT=true',
    'const {createRoot}=await import("react-dom/client")',
    'const node=win.document.createElement("main");win.document.body.append(node)',
    'const root=createRoot(node);const writes=[]',
    'const props={selectionCore:selection,composerItems:[',
    '  {kind:"model",id:"model_id",label:"Model",models:[{model_id:"one",name:"One",provider:"test"}]},',
    '  {id:"filesystem_mode",label:"Files",placement:"permission",options:[',
    '    {label:"Deny",value:"workspace_rw_deny"},{label:"Ask",value:"workspace_rw_ask"}]},',
    '  {id:"access",label:"Network",placement:"permission",options:[',
    '    {label:"Off",value:"none"},{label:"On",value:"internet_client"}]},',
    '  {id:"host_loopback",label:"Local",placement:"permission",options:[',
    '    {label:"Off",value:false},{label:"On",value:true}]}],',
    '  inputBuffer:{push(){throw Error("No Send expected")}},',
    '  onPermissionSelectionChange(field,value){writes.push({field,value})},',
    '  onAccessSelectionChange(){throw Error("Legacy access callback invoked")},',
    '  onHostLoopbackSelectionChange(){throw Error("Legacy loopback callback invoked")}}',
    'await act(async()=>root.render(createElement(ChatComposer,props)))',
    'await act(async()=>node.querySelector(".chat-composer__sandbox").click())',
    'async function choose(tab){',
    '  await act(async()=>node.querySelectorAll(".composer-permission__tab")[tab].click())',
    '  await act(async()=>node.querySelectorAll(".composer-permission__choice")[1].click())',
    '}',
    'await choose(0);await choose(1);await choose(2)',
    'await act(async()=>root.unmount())',
    'process.stdout.write(JSON.stringify(writes));await win.happyDOM.close()',
  ].join("\n")
  const output = spawnSync("bun", ["-e", code], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8", windowsHide: true, timeout: 30000,
  })
  assert.equal(output.status, 0, output.stderr || output.error?.message)
  assert.deepEqual(JSON.parse(output.stdout), [
    { field: "filesystem_mode", value: "workspace_rw_ask" },
    { field: "access", value: "internet_client" },
    { field: "host_loopback", value: true },
  ])
})
