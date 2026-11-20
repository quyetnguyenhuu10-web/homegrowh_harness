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
  JSON.stringify({ version: 1, installed: ["codex-gateway"] }) + "\n")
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

try {
  const pages = await until(async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json(),
    availablePages => availablePages.some(candidate => candidate.url.includes("/index.html")), "Renderer page")
  const page = pages.find(candidate => candidate.url.includes("/index.html"))
  socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })
  await until(() => evaluate('document.documentElement.dataset.desktopReady'), value => value === "true", "Desktop ready")
  await until(modelIds, ids => ids.filter(id => id.startsWith("codex/")).length === 8,
    "Codex models restored from extension RAM on Desktop startup")
  console.log("CODEX_EXTENSION_RESTORED_ON_STARTUP_PASS")
  await evaluate('document.querySelector(".chat-header__right-panel")?.click(); true')
  // Codex is a separate model-owning extension, using the same Host model
  // registration protocol without injecting another Chat Workspace runtime.
  const codexEntry = '([...document.querySelectorAll(".extension-entry")].find(e=>e.textContent.includes("OpenAI Codex")))'
  await until(() => evaluate(codexEntry+'!==undefined'), Boolean, "Codex catalog entry")
  // Uninstall then reinstall to verify that only the live extension controls
  // its own model catalog; it must not remain present via settings.toml.
  await evaluate(codexEntry+'.querySelector("button").click();true')
  await until(modelIds, ids => ids.filter(id=>id.startsWith("codex/")).length===0,
    "Codex models removed after uninstall")
  if (!original.equals(readFileSync(settings))) throw Error("Codex persisted models to settings.toml")
  await evaluate(codexEntry+'.querySelector("button").click();true')
  await sleep(1000)
  const codexInstallError = await evaluate('(()=>{const entry='+codexEntry+';const warning=entry?.querySelector(".extension-install-error");return warning && !warning.hidden ? warning.textContent : null})()')
  if (codexInstallError) throw Error("Codex extension installation failed: "+codexInstallError)
  await until(modelIds, ids => ids.filter(id=>id.startsWith("codex/")).length===8, "Codex in-RAM model registration")
  console.log("CODEX_EXTENSION_MODELS_REGISTERED_PASS")
  const codexIcon = await evaluate('(()=>{const entry='+codexEntry+';const svg=entry?.querySelector(".extension-entry-icon svg");return {path:svg?.querySelector("path")?.getAttribute("d")?.slice(0,13),fill:svg && getComputedStyle(svg).fill,color:entry && getComputedStyle(entry.querySelector(".extension-entry-icon")).color}})()')
  if (!codexIcon.path?.startsWith("M8.086.457") || codexIcon.fill !== codexIcon.color)
    throw Error("Codex extension must show its official command glyph in the correct theme color")
  const codexRail = await evaluate('document.querySelector(".host-contributed-action[data-extension-id=codex-gateway]")!==null')
  if (!codexRail) throw Error("Codex icon missing from extension rail")
  await evaluate('document.querySelector(".host-contributed-action[data-extension-id=codex-gateway]").click();true')
  await until(() => evaluate('document.querySelector("#hh-extension-view .cw-page h3")?.textContent'),
    title => title==="Kết nối Codex", "Codex connect panel mount")
  const codexConnect = await evaluate('(()=>({steps:document.querySelectorAll("#hh-extension-view .cw-progress-step").length,buttons:[...document.querySelectorAll("#hh-extension-view button")].map(b=>b.textContent),body:document.querySelector("#hh-extension-view .cw-guide").textContent}))()')
  if (codexConnect.steps!==0 || !codexConnect.buttons.includes("Kết nối"))
    throw Error("Codex setup must expose one-click connection without wizard")
  if (!codexConnect.body.includes("ĐĂNG NHẬP OPENAI"))
    throw Error("Codex connect panel must explain OAuth login")
  console.log("CODEX_EXTENSION_ICON_AND_CONNECT_PASS")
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
