import { spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const desktop = resolve(import.meta.dirname, "..")
const temporary = mkdtempSync(join(tmpdir(), "hh-panel-no-git-"))
const workspace = join(temporary, "ordinary-folder")
mkdirSync(workspace)

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(resolve(desktop, "node_modules/electron/dist/electron.exe"), [
  desktop, "--remote-debugging-port=9361", "--hidden",
  "--workspace", workspace, "--profile", join(temporary, "profile"),
  "--db-root", join(temporary, "database"),
], { cwd: desktop, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
let stderr = ""
child.stderr?.on("data", data => { stderr = (stderr + String(data)).slice(-3500) })
const sleep = duration => new Promise(done => setTimeout(done, duration))
const targets = async () => await (await fetch("http://127.0.0.1:9361/json/list")).json()
async function until(load, check, label) {
  let last
  for (let i = 0; i < 150; i++) {
    try {
      last = await load()
      if (check(last)) return last
    } catch { /* The renderer may not have started yet. */ }
    await sleep(160)
  }
  throw Error(`${label}: ${JSON.stringify(last)}; ${stderr}`)
}
async function connect(page) {
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let id = 0
  return {
    socket,
    evaluate(expression) {
      return new Promise((resolve, reject) => {
        const requestId = ++id
        const handler = event => {
          const packet = JSON.parse(event.data)
          if (packet.id !== requestId) return
          clearTimeout(timeout)
          socket.removeEventListener("message", handler)
          if (packet.error || packet.result?.exceptionDetails) {
            reject(Error(JSON.stringify(packet)))
          } else resolve(packet.result?.result?.value)
        }
        const timeout = setTimeout(() => {
          socket.removeEventListener("message", handler)
          reject(Error("CDP evaluation timed out"))
        }, 10000)
        socket.addEventListener("message", handler)
        socket.send(JSON.stringify({ id: requestId, method: "Runtime.evaluate",
          params: { expression, awaitPromise: true, returnByValue: true } }))
      })
    },
  }
}

try {
  const listing = await until(targets, pages =>
    pages.some(page => page.url.includes("hh-desktop://")), "Desktop page")
  const chat = await connect(listing.find(page => page.url.includes("hh-desktop://")))
  await until(() => chat.evaluate('!!document.querySelector(".chat-header__right-panel")'),
    Boolean, "Right Panel button")
  await chat.evaluate('document.querySelector(".chat-header__right-panel").click();true')
  const isGitPanel = page => /^http:\/\/127\.0\.0\.1:\d+\//.test(page.url) && page.url.endsWith("/panel.html")
  const loaded = await until(targets, pages => pages.some(isGitPanel), "GitHub renderer")
  const panel = await connect(loaded.find(isGitPanel))
  const state = await until(() => panel.evaluate(`JSON.stringify({
    nonGit: document.querySelector(".github-panel-not-repo")?.textContent,
    gitToolbar: !!document.querySelector(".github-review-toolbar"),
    errorBanner: !!document.querySelector(".github-panel-error-banner"),
  })`).then(JSON.parse), value => !!value.nonGit, "Non-Git plugin UI")
  if (!state.nonGit.includes("không phải Git repository") || state.gitToolbar || state.errorBanner)
    throw Error(`Incorrect non-Git state: ${JSON.stringify(state)}`)
  console.log("NON_GIT_UI_PASS", state)

  const contract = await panel.evaluate(`fetch("./api", {method:"POST", headers:{"Content-Type":"application/json"},
    body:JSON.stringify({operation:"comparison_refs",args:{}})})
    .then(response => response.json())`)
  if (!contract?.error || typeof contract.error.source !== "string" ||
    !Array.isArray(contract.error.causes) || !Array.isArray(contract.error.data))
    throw Error(`Plugin HHError was not forwarded intact: ${JSON.stringify(contract)}`)
  console.log("GIT_ERROR_TRANSPORT_PASS", contract.error.source, contract.error.operation)
  panel.socket.close()
  await chat.evaluate('document.querySelector(".chat-header__right-panel").click();true')
  await until(() => chat.evaluate('!!document.querySelector(".hh-right-panel-slot")'),
    value => !value, "Close non-Git panel")
  chat.socket.close()
  console.log("NON_GIT_CLOSE_PASS")
} finally {
  child.kill()
  await Promise.race([new Promise(done => child.once("exit", done)), sleep(1100)])
  try { rmSync(temporary, { recursive: true, force: true, maxRetries: 9, retryDelay: 160 }) }
  catch (error) { console.warn("Test fixture cleanup deferred:", String(error)) }
}
