import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

/** Independent model-provider E2E; does not depend on visual CSS snapshots. */
const desktop = resolve(import.meta.dirname, "..")
const root = resolve(desktop, "../..")
const settings = join(root, "configs/settings.toml")
const original = readFileSync(settings)
const temporary = mkdtempSync(join(tmpdir(), "hh-model-extension-e2e-"))
const workspace = join(temporary, "workspace")
mkdirSync(workspace)
writeFileSync(join(temporary, "mcp.toml"), "[mcpServers]\n")
const profile = join(temporary, "profile")
mkdirSync(profile)
writeFileSync(join(profile, "extensions-installed.json"),
  JSON.stringify({ version: 1, installed: ["chatgpt-web", "codex-gateway"] }) + "\n")
const probe = createServer()
await new Promise((done, fail) => {
  probe.once("error", fail)
  probe.listen(0, "127.0.0.1", done)
})
const port = probe.address().port
await new Promise(done => probe.close(done))
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(join(desktop, "node_modules/electron/dist/electron.exe"), [
  desktop, `--remote-debugging-port=${port}`, "--hidden",
  "--workspace", workspace, "--db-root", join(temporary, "db"),
  "--profile", profile, "--mcp-config", join(temporary, "mcp.toml"),
], { cwd: desktop, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
let stderr = ""
child.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-8000) })
const sleep = delay => new Promise(done => setTimeout(done, delay))
async function until(action, test, title, attempts = 180) {
  let value
  for (let i = 0; i < attempts; i++) {
    try { value = await action(); if (test(value)) return value } catch { /* bootstrapping */ }
    await sleep(170)
  }
  throw Error(`${title}: ${JSON.stringify(value)} ${stderr}`)
}
let socket
let rpcIndex = 0
async function evaluate(expression) {
  const id = ++rpcIndex
  const response = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(Error("CDP did not answer")), 12000)
    const listener = event => {
      const reply = JSON.parse(event.data)
      if (reply.id !== id) return
      socket.removeEventListener("message", listener)
      clearTimeout(timer)
      if (reply.error || reply.result?.exceptionDetails) fail(Error(JSON.stringify(reply).slice(0, 1200)))
      else done(reply.result?.result?.value)
    }
    socket.addEventListener("message", listener)
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: {
      expression, awaitPromise: true, returnByValue: true,
    } }))
  })
  return response
}
const modelIds = async () => {
  const reply = await evaluate('window.desktop.request({method:"bootstrap"})')
  if (reply?.error || !Array.isArray(reply?.value?.models)) throw Error("Invalid model bootstrap")
  return reply.value.models.map(model => model.model_id)
}
const owned = ids => ids.filter(id => id.startsWith("chatgpt-web/") || id.startsWith("chatgpt-web-cos/"))
try {
  const pages = await until(async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json(),
    pages => pages.some(page => page.url.includes("/index.html")), "Renderer page")
  const page = pages.find(page => page.url.includes("/index.html"))
  socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })
  await until(() => evaluate('document.documentElement.dataset.desktopReady'), value => value === "true", "Desktop ready")
  await until(modelIds, ids => owned(ids).length === 3, "Installed model restored from plugin RAM on Desktop startup")
  await until(modelIds, ids => ids.filter(id=>id.startsWith("codex/")).length === 7,
    "Codex models restored from extension RAM on Desktop startup")
  console.log("CODEX_EXTENSION_RESTORED_ON_STARTUP_PASS")
  console.log("EXTENSION_MODELS_RESTORED_ON_STARTUP_PASS")
  await evaluate('document.querySelector(".chat-header__right-panel")?.click(); true')
  await until(() => evaluate('[...document.querySelectorAll(".extension-entry")].some(e=>e.textContent.includes("ChatGPT Web"))'),
    Boolean, "ChatGPT Web extension catalog")
  const openaiIcon = await evaluate('(() => { const entry = [...document.querySelectorAll(".extension-entry")].find(e=>e.textContent.includes("ChatGPT Web")); const box=entry?.querySelector(".extension-entry-icon"); const svg = box?.querySelector("svg"); return {viewBox:svg?.getAttribute("viewBox"),path:svg?.querySelector("path")?.getAttribute("d")?.slice(0,14),fill:svg && getComputedStyle(svg).fill,boxColor:box && getComputedStyle(box).color} })()')
  if (openaiIcon?.viewBox !== "0 0 24 24" || !openaiIcon.path?.startsWith("M22.282 9.821")
    || openaiIcon.fill !== openaiIcon.boxColor) throw Error("ChatGPT extension icon must match its box foreground: " + JSON.stringify(openaiIcon))
  console.log("EXTENSION_OPENAI_ICON_PASS")
  const rail = await evaluate('document.querySelector(".host-contributed-action[data-extension-id=chatgpt-web]") !== null')
  if (!rail) throw Error("Installed ChatGPT Web did not contribute an extension rail icon")
  await evaluate('document.querySelector(".host-contributed-action[data-extension-id=chatgpt-web]").click();true')
  await until(() => evaluate('document.querySelector("#hh-extension-view .cw-guide .cw-page h3")?.textContent'),
    text => text === "Thêm extension vào Chrome", "ChatGPT Web setup panel mount")
  await evaluate('window.__chatgptMountedGuide=document.querySelector("#hh-extension-view .cw-guide");document.querySelector(".host-contributed-action[data-extension-id=chatgpt-web]").click();true')
   await until(() => evaluate('document.querySelector("#hh-host-panel")?.dataset.panelPhase'),
     value => value === "closed", "Second click closes ChatGPT Web panel")
   const closed = await evaluate('JSON.stringify({rail:document.querySelector("#hh-host-panel")?.dataset.railVisible,selected:document.querySelector(".host-contributed-action[data-extension-id=chatgpt-web]")?.getAttribute("aria-pressed")})')
   if (closed !== '{"rail":"true","selected":"false"}')
     throw Error("Extension toggle did not clear selection while retaining the rail: " + closed)
   await evaluate('document.querySelector(".host-contributed-action[data-extension-id=chatgpt-web]").click();true')
   await until(() => evaluate('document.querySelector("#hh-host-panel")?.dataset.panelPhase'),
     value => value === "ready", "Third click reopens ChatGPT Web panel")
   if (!(await evaluate('window.__chatgptMountedGuide===document.querySelector("#hh-extension-view .cw-guide")')))
     throw Error("Reopening the same extension unnecessarily remounted its UI")
   console.log("EXTENSION_ICON_REPEAT_TOGGLE_PASS")
   const wizard = await evaluate('JSON.stringify((()=>({steps:document.querySelectorAll("#hh-extension-view .cw-progress-step").length,copy:[...document.querySelectorAll("#hh-extension-view .cw-copy code")].map(x=>x.textContent),folderButton:[...document.querySelectorAll("#hh-extension-view button")].some(x=>x.textContent.includes("Mở thư mục Chrome extension")),testButtons:[...document.querySelectorAll("#hh-extension-view button")].filter(x=>x.textContent.includes("Chạy thử")).length}))())')
  const setup = JSON.parse(wizard)
  if (setup.steps !== 5 || setup.copy.some(line => /[a-z]:\\|tunnel_[a-z0-9]{32}/i.test(line))
    || setup.testButtons !== 0) throw Error("ChatGPT Web setup walkthrough is incomplete: " + wizard)
  await until(() => evaluate('[...document.querySelectorAll("#hh-extension-view button")].some(b=>b.textContent==="Tiếp tục →")'),
    Boolean, "ChatGPT panel stable after rail toggle")
  for (let step = 2; step <= 5; step++) {
    await until(() => evaluate('[...document.querySelectorAll("#hh-extension-view button")].some(b=>b.textContent==="Tiếp tục →")'),
      Boolean, "ChatGPT next-page navigation available")
    await evaluate('[...document.querySelectorAll("#hh-extension-view button")].find(b=>b.textContent==="Tiếp tục →")?.click();true')
    const phase = await evaluate('document.querySelector("#hh-extension-view .cw-page-meta")?.textContent')
    if (!phase?.includes("BƯỚC "+step+" / 5"))
      throw Error("Wizard page navigation is broken: "+phase)
    if (step === 3 || step === 4) {
      const content = await evaluate('document.querySelector("#hh-extension-view .cw-page")?.textContent')
      if (!content.includes("Tunnel ID") || /tunnel_[a-f0-9]{32}/.test(content)
        || /[a-z]:\\homegrowh_harness/i.test(content))
        throw Error("Generic installer must explain Tunnel ID without revealing a personal identifier")
    }
    if (step === 4) {
      const manual = await evaluate('[...document.querySelectorAll("#hh-extension-view .cw-copy code")].map(n=>n.textContent)')
      if (!manual.includes("node plugins/chatgpt-web/src/setup-cli.mjs connect TUNNEL_ID")
        || !manual.includes("node plugins/chatgpt-web/src/setup-cli.mjs status")
        || !manual.includes("node plugins/chatgpt-web/src/setup-cli.mjs disconnect"))
        throw Error("Manual backend setup lacks tunnel/key-aware commands: " + JSON.stringify(manual))
      const before = await evaluate('(()=>{let style=document.createElement("style");style.id="hh-e2e-small-panel";style.textContent=".cw-page {max-height:180px !important}";document.head.append(style);let page=document.querySelector("#hh-extension-view .cw-page");page.scrollTop=page.scrollHeight;return {top:page.scrollTop,height:page.scrollHeight,client:page.clientHeight}})()')
      if (before.top <= 0) throw Error("Test panel does not have a scrollable viewport: "+JSON.stringify(before))
      await evaluate('document.querySelector("#hh-extension-view .cw-copy-button").click();true')
      await until(() => evaluate('document.querySelector("#hh-extension-view .cw-copy-button")?.textContent'),
        text => text === "Đã sao chép ✓", "Copy feedback")
      const afterCopy = await evaluate('document.querySelector("#hh-extension-view .cw-page")?.scrollTop')
      if (Math.abs(afterCopy-before.top)>1)
        throw Error("Copy button incorrectly reset the page scroll: "+JSON.stringify({before,afterCopy}))
      await until(() => evaluate('document.querySelector("#hh-extension-view .cw-action--refresh")?.disabled'),
        disabled => disabled === false, "ChatGPT status ready for a manual refresh")
      await evaluate('window.__chatgptStablePage=document.querySelector("#hh-extension-view .cw-page");document.querySelector("#hh-extension-view .cw-action--refresh").click();true')
      await until(() => evaluate('document.querySelector("#hh-extension-view .cw-action--refresh")?.disabled'),
        disabled => disabled === true, "ChatGPT status worker started")
      await until(() => evaluate('[...document.querySelectorAll("#hh-extension-view button")].some(b=>b.textContent==="Kiểm tra lại")'),
        Boolean, "Refreshed setup status")
      if (!(await evaluate('window.__chatgptStablePage===document.querySelector("#hh-extension-view .cw-page")')))
        throw Error("ChatGPT status refresh needlessly recreated the instruction DOM")
      const afterRefresh = await evaluate('(()=>{let p=document.querySelector("#hh-extension-view .cw-page");return {top:p.scrollTop,bottom:p.scrollHeight-p.clientHeight-p.scrollTop}})()')
      if (afterRefresh.top < 1 || afterRefresh.bottom > 2)
        throw Error("Status refresh incorrectly reset scroll: "+JSON.stringify({before,afterRefresh}))
      console.log("EXTENSION_SETUP_SCROLL_STABLE_PASS")
    }
  }
  const controls = await evaluate('(()=>({id:document.querySelector("#hh-extension-view input[type=text]")?.value,secretType:document.querySelector("#hh-extension-view input[type=password]")?.type,secretValue:document.querySelector("#hh-extension-view input[type=password]")?.value,buttons:[...document.querySelectorAll("#hh-extension-view button")].map(b=>b.textContent)}))()')
  if (controls.id !== "" || controls.secretType !== "password" ||
    controls.secretValue !== "" ||
    !controls.buttons.includes("Kết nối") && !controls.buttons.includes("Đang kết nối…") ||
    !controls.buttons.includes("Ngắt kết nối"))
    throw Error("Connect/disconnect form is missing or prefilled with private data: " + JSON.stringify(controls))
  console.log("EXTENSION_SETUP_CONNECT_FORM_PASS")
  await evaluate('(()=>{let page=document.querySelector("#hh-extension-view .cw-page");page.scrollTop=page.scrollHeight;let inputs=page.querySelectorAll("input");inputs[0].value="tunnel_example_from_user";inputs[1].value="sk-local-test-placeholder";return true})()')
  const beforeFormRefresh = await evaluate('(()=>{let p=document.querySelector("#hh-extension-view .cw-page");return {top:p.scrollTop,bottom:p.scrollHeight-p.clientHeight-p.scrollTop}})()')
  await evaluate('window.__chatgptStableForm=document.querySelector("#hh-extension-view .cw-page");document.querySelector("#hh-extension-view .cw-action--refresh").click();true')
  await until(() => evaluate('document.querySelector("#hh-extension-view .cw-action--refresh")?.disabled'),
    disabled => disabled === true, "ChatGPT form status worker started")
  await until(() => evaluate('[...document.querySelectorAll("#hh-extension-view button")].some(b=>b.textContent==="Kiểm tra lại")'),
    Boolean, "Refreshed form status")
  if (!(await evaluate('window.__chatgptStableForm===document.querySelector("#hh-extension-view .cw-page")')))
    throw Error("ChatGPT form status refresh recreated form elements")
  const afterFormRefresh = await evaluate('(()=>{let page=document.querySelector("#hh-extension-view .cw-page");return {scroll:page.scrollTop,bottom:page.scrollHeight-page.clientHeight-page.scrollTop,values:[...page.querySelectorAll("input")].map(x=>x.value)}})()')
  if (beforeFormRefresh.top > 0 && (afterFormRefresh.scroll < 1 || afterFormRefresh.bottom > 2)
    || afterFormRefresh.values[0] !== "tunnel_example_from_user"
    || afterFormRefresh.values[1] !== "sk-local-test-placeholder")
    throw Error("Form refresh cleared inputs or scroll: "+JSON.stringify({
      beforeFormRefresh, afterScroll: afterFormRefresh.scroll, preserved: afterFormRefresh.values.map(x=>Boolean(x)) }))
  await evaluate('document.querySelector("#hh-extension-view input[type=password]").value="";true')
  console.log("EXTENSION_SETUP_FORM_REFRESH_STABLE_PASS")
  console.log("EXTENSION_SETUP_PANEL_5_STAGES_PASS")
  // Do not click the live-send button: setup diagnostics must never send a
  // ChatGPT prompt during an automated UI test.
  await evaluate('document.querySelector(".extension-catalog-toggle").click();true')
  await evaluate('([...document.querySelectorAll(".extension-entry")].find(e=>e.textContent.includes("ChatGPT Web"))).querySelector("button").click();true')
  await until(modelIds, ids => owned(ids).length === 0, "Uninstall RAM model catalog")
  if (owned(await modelIds()).length) throw Error("Uninstalled models leaked from settings.toml")
  await evaluate('([...document.querySelectorAll(".extension-entry")].find(e=>e.textContent.includes("ChatGPT Web"))).querySelector("button").click();true')
  await until(modelIds, ids => owned(ids).length === 3, "Installed RAM model catalog")
  console.log("EXTENSION_MODELS_INSTALLED_PASS", owned(await modelIds()))
  await evaluate('document.querySelector(".chat-composer__model").click();true')
  await until(() => evaluate('[...document.querySelectorAll(".model-dropup__option-name")].map(n=>n.textContent)'),
    names => names.some(name => name.includes("ChatGPT (experimental)")), "Live model picker refresh")
  console.log("EXTENSION_MODELS_PICKER_REFRESH_PASS")
  await evaluate('([...document.querySelectorAll(".model-dropup__option")].find(b=>b.textContent.includes("ChatGPT (experimental)"))).click();true')
  await until(() => evaluate('document.querySelector(".chat-composer__model-label")?.textContent'),
    label => label?.includes("ChatGPT (experimental)"), "In-memory extension model selection")
  console.log("EXTENSION_MODELS_SELECTION_PASS")
  await evaluate('([...document.querySelectorAll(".extension-entry")].find(e=>e.textContent.includes("ChatGPT Web"))).querySelector("button").click();true')
  await until(modelIds, ids => owned(ids).length === 0, "Extension model unloading")
  await until(() => evaluate('document.querySelector(".chat-composer__model-label")?.textContent'),
    label => label && !label.includes("ChatGPT (experimental)"), "Picker falls back after extension uninstall")
  console.log("EXTENSION_MODELS_UNINSTALLED_PASS")
  if (!original.equals(readFileSync(settings))) throw Error("Extension modified settings.toml")
  console.log("EXTENSION_MODELS_NO_SETTINGS_WRITE_PASS")
  // Codex is a separate model-owning extension, using the same Host model
  // registration protocol without injecting another Chat Workspace runtime.
  const codexEntry = '([...document.querySelectorAll(".extension-entry")].find(e=>e.textContent.includes("OpenAI Codex")))'
  await until(() => evaluate(codexEntry+'!==undefined'), Boolean, "Codex catalog entry")
  // Uninstall then reinstall to verify that only the live extension controls
  // its 7-model catalog; it must not remain present via settings.toml.
  await evaluate(codexEntry+'.querySelector("button").click();true')
  await until(modelIds, ids => ids.filter(id=>id.startsWith("codex/")).length===0,
    "Codex models removed after uninstall")
  if (!original.equals(readFileSync(settings))) throw Error("Codex persisted models to settings.toml")
  await evaluate(codexEntry+'.querySelector("button").click();true')
  await sleep(1000)
  const codexInstallError = await evaluate('(()=>{const entry='+codexEntry+';const warning=entry?.querySelector(".extension-install-error");return warning && !warning.hidden ? warning.textContent : null})()')
  if (codexInstallError) throw Error("Codex extension installation failed: "+codexInstallError)
  await until(modelIds, ids => ids.filter(id=>id.startsWith("codex/")).length===7, "Codex in-RAM model registration")
  console.log("CODEX_EXTENSION_MODELS_REGISTERED_PASS")
  const codexIcon = await evaluate('(()=>{const entry='+codexEntry+';const svg=entry?.querySelector(".extension-entry-icon svg");return {path:svg?.querySelector("path")?.getAttribute("d")?.slice(0,13),fill:svg && getComputedStyle(svg).fill,color:entry && getComputedStyle(entry.querySelector(".extension-entry-icon")).color}})()')
  if (!codexIcon.path?.startsWith("M8.086.457") || codexIcon.fill !== codexIcon.color)
    throw Error("Codex extension must show its official command glyph in the correct theme color")
  const codexRail = await evaluate('document.querySelector(".host-contributed-action[data-extension-id=codex-gateway]")!==null')
  if (!codexRail) throw Error("Codex icon missing from extension rail")
  await evaluate('document.querySelector(".host-contributed-action[data-extension-id=codex-gateway]").click();true')
  await until(() => evaluate('document.querySelector("#hh-extension-view .cw-page h3")?.textContent'),
    title => title==="Thêm Codex Extension", "Codex setup panel mount")
  const codexWizard = await evaluate('(()=>({steps:document.querySelectorAll("#hh-extension-view .cw-progress-step").length,body:document.querySelector("#hh-extension-view .cw-guide").textContent}))()')
  if (codexWizard.steps!==5) throw Error("Codex setup guide is not five steps")
  await until(() => evaluate('[...document.querySelectorAll("#hh-extension-view button")].find(b=>b.textContent==="Tiếp tục →")?.disabled'),
    disabled => disabled===false, "Codex initial read-only status completed")
  for (let step=2;step<=5;step++) {
    await evaluate('[...document.querySelectorAll("#hh-extension-view button")].find(b=>b.textContent==="Tiếp tục →").click();true')
    const phase = await evaluate('document.querySelector("#hh-extension-view .cw-page-meta")?.textContent')
    if (!phase?.includes("BƯỚC "+step+" / 5")) throw Error("Codex wizard navigation failed: "+phase)
  }
  const codexFinal = await evaluate('document.querySelector("#hh-extension-view .cw-page")?.textContent')
  if (!codexFinal.includes("Codex OAuth") || !codexFinal.includes("Chọn model Codex"))
    throw Error("Codex final verification instructions are incomplete")
  await until(() => evaluate('document.querySelector("#hh-extension-view .cw-action--refresh")?.disabled'),
    disabled => disabled === false, "Codex status ready")
  await evaluate('window.__codexStablePage=document.querySelector("#hh-extension-view .cw-page");document.querySelector("#hh-extension-view .cw-action--refresh").click();true')
  await until(() => evaluate('document.querySelector("#hh-extension-view .cw-action--refresh")?.disabled'),
    disabled => disabled === true, "Codex status worker started")
  await until(() => evaluate('document.querySelector("#hh-extension-view .cw-action--refresh")?.disabled'),
    disabled => disabled === false, "Codex status worker finished")
  if (!(await evaluate('window.__codexStablePage===document.querySelector("#hh-extension-view .cw-page")')))
    throw Error("Codex status refresh unnecessarily recreated wizard DOM")
  console.log("EXTENSION_STATUS_INCREMENTAL_NO_DOM_REBUILD_PASS")
  console.log("CODEX_EXTENSION_ICON_AND_WIZARD_PASS")
  await evaluate('document.querySelector(".extension-catalog-toggle").click();true')
  await evaluate(codexEntry+'.querySelector("button").click();true')
  await until(modelIds, ids => ids.filter(id=>id.startsWith("codex/")).length===0, "Codex models disappear on uninstall")
  if (!original.equals(readFileSync(settings))) throw Error("Codex extension modified settings.toml")
  console.log("CODEX_EXTENSION_UNINSTALL_NO_SETTINGS_WRITE_PASS")
} finally {
  socket?.close()
  child.kill()
  if (child.exitCode === null) await Promise.race([
    new Promise(done => child.once("exit", done)), sleep(4500),
  ])
  try { rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }) }
  catch (cause) { console.warn("Temporary Electron test directory cleanup deferred", String(cause)) }
}
