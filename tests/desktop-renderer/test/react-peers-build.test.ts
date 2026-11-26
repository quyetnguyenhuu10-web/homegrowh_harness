import { expect, test } from "bun:test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { browserReactAliases } from "../../../plugins/chat-workspace/scripts/react-peers.js"

test("desktop skeleton is a packaged SDK asset, without live React SSR in the application build", () => {
  const root = resolve(import.meta.dir, "..")
  // Isolate the real build-side SSR import without test mocks or browser
  // bundler aliases. The old plugin react-dom/server + SDK React failed here.
  const probe = spawnSync(process.execPath, ["-e", `
    import { readFileSync } from "node:fs"
    const html = readFileSync(new URL(import.meta.resolve("@hh/chat-ui-react/skeleton.html")), "utf8")
    if (!html.includes('hh-startup-skeleton') || !html.includes('hh-skeleton-chat-header'))
      throw Error('Desktop skeleton did not render')
    console.log('desktop-skeleton-react-ok')
    process.exit(0)
  `], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000 })
  expect(probe.error).toBeUndefined()
  expect(probe.status).toBe(0)
  expect(probe.stderr).toBe("")
  expect(probe.stdout).toContain("desktop-skeleton-react-ok")
}, 20000)

test("browser build aliases unify SDK and caller React peers, including JSX subpaths", async () => {
  const root = resolve(import.meta.dir, "..")
  const fixture = await mkdtemp(resolve(root, ".react-peer-"))
  try {
    const entry = resolve(fixture, "consumer.tsx")
    await writeFile(entry, `
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { useLocale } from "@hh/chat-ui-react/locale"
import { createChatClientState } from "@hh/chat-client/state"
import { createChatSendOwner } from "@hh/chat-client/send"
import { createChatRenderBuffer } from "@hh/chat-presentation-core/buffers"
import { isRenderItem, isRequest } from "@hh/desktop-protocol"
function View() { const { locale } = useLocale(); return createElement("span", null, locale) }
if (renderToStaticMarkup(createElement(View)) !== "<span>vi</span>") throw Error("Peer render failed")
const buffer = createChatRenderBuffer([])
const state = createChatClientState({createRenderBuffer:()=>buffer,maxRenderRows:240,
  navigation:{open(){}},activity:{observe(){},forget(){}},contextUsage:{set(){}},
  isRow:isRenderItem,error:(operation,message)=>({source:"fixture",operation,type:"test",message,data:[],causes:[]})})
if(typeof state.closeView!=="function" || typeof buffer.historyEdges!=="function") throw Error("Stale Chat SDK artifact")
const storage={getItem:()=>null,setItem(){}}
if(typeof createChatSendOwner(storage,()=>{}).markDispatched!=="function") throw Error("Stale Send SDK artifact")
const row={type:"error",id:"e",sendId:"s",error:{source:"fixture",operation:"history",type:"test",message:"fixture",data:[],causes:[]}}
if(!isRenderItem(row)||!isRequest({method:"remember_repository",repositoryPath:"D:/fixture"}))
  throw Error("Stale desktop protocol")
console.log("single-react-peer")
// This isolated render probe has no application lifetime. React's browser
// scheduler may retain MessageChannel handles in a Node/Bun host.
process.exit(0)
`)
    for (const name of ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react/compiler-runtime", "react-dom", "react-dom/client", "react-dom/server"])
      expect(browserReactAliases[name as keyof typeof browserReactAliases]).toBeString()
    // Build outside the legacy test preload: its module aliases must not affect
    // the bundler graph whose real peer deduplication this regression verifies.
    const builder = resolve(fixture, "build.ts")
    await writeFile(builder, `
import { resolve } from "node:path"
import { browserReactPeers } from "../../../plugins/chat-workspace/scripts/react-peers.js"
const output = await Bun.build({entrypoints:[resolve(import.meta.dir,"consumer.tsx")],
  outdir:resolve(import.meta.dir,"out"),target:"browser",format:"esm",plugins:[browserReactPeers],
  define:{"process.env.NODE_ENV":JSON.stringify("production")}})
if (!output.success) throw new AggregateError(output.logs, "Consumer bundle failed")
`)
    const built = spawnSync(process.execPath, [builder], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000 })
    expect(built.error).toBeUndefined()
    expect(built.stderr).toBe("")
    expect(built.status).toBe(0)
    const run = spawnSync(process.execPath, [resolve(fixture, "out/consumer.js")], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000,
    })
    expect(run.error).toBeUndefined()
    expect(run.stderr).toBe("")
    expect(run.status).toBe(0)
    expect(run.stdout).toContain("single-react-peer")
  } finally { await rm(fixture, { recursive: true, force: true }) }
}, 20000)
