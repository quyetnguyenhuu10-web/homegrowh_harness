/** Start the three independent local owners as one supervised Desktop stack.
 * Run from any directory: node D:/homegrowh_harness/scripts/start-all.mjs
 *
 * Root:    fixed loopback :8080, canonical SQLite and Native Session owner.
 * Chat:    ephemeral loopback port, reports chat_control_ready on stdout.
 * Desktop: receives that exact Chat URL; no manually configured grant/token.
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { createConnection } from "node:net"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { installedExecutable } from "./runtime-install.mjs"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const rootPort = Number(process.env.HH_ROOT_API_PORT ?? 8080)
if (!Number.isSafeInteger(rootPort) || rootPort < 1 || rootPort > 65535)
  throw Error("Invalid HH_ROOT_API_PORT for the local Root listener")
const rootOrigin = `http://127.0.0.1:${rootPort}`
const rustRoot = process.env.HH_ROOT_BACKEND === "rust"
const rootEntry = resolve(root, rustRoot ? "backend/scripts/start-rust.mjs" : "backend/scripts/start.mjs")
const chatEntry = resolve(root, "plugins/chat-workspace/scripts/start-backend.mjs")
const desktopEntry = resolve(root, "host/desktop/scripts/start.mjs")

function validateBuild() {
  const required = [
    rustRoot
      ? ["Rust Root", "backend/rust/root-backend/target/release/" + (process.platform === "win32" ? "hh-root-transport-g4.exe" : "hh-root-transport-g4"), "cargo build --release --manifest-path backend/rust/root-backend/Cargo.toml"]
      : ["Root", "backend/dist/root.mjs", "npm --prefix backend run build"],
    ["Chat", "plugins/chat-workspace/dist/backend/workspace_service.mjs",
      "node plugins/chat-workspace/scripts/build-backend.mjs"],
    ["Chat renderer", "plugins/chat-workspace/dist/desktop/index.html",
      "npm --prefix host/desktop run build:js"],
    ["Desktop", "host/desktop/dist/main.cjs", "npm --prefix host/desktop run build:js"],
  ]
  for (const [owner, path, command] of required) {
    if (!existsSync(resolve(root, path)))
      throw Error(`${owner} chua build (${path}). Chay: ${command}`)
  }
  const jobOwner = installedExecutable("job_owner_host.exe")
  if (!existsSync(jobOwner))
    throw Error(`Thieu Native Job Owner: ${jobOwner}. Hay build/cai dat Native truoc.`)
}

// Never silently reuse a possibly stale Root or compete for the same SQLite
// directory. This also avoids killing a Root started by another terminal.
async function rootPortIsBusy() {
  return new Promise(resolveBusy => {
    const socket = createConnection({ host: "127.0.0.1", port: rootPort })
    socket.once("connect", () => { socket.destroy(); resolveBusy(true) })
    socket.once("error", () => { socket.destroy(); resolveBusy(false) })
    socket.setTimeout(1200, () => { socket.destroy(); resolveBusy(true) })
  })
}

function start(name, entry, args, env, captureOutput = false) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: root, env, windowsHide: true,
    stdio: [captureOutput ? "pipe" : "inherit", captureOutput ? "pipe" : "inherit", "inherit"],
  })
  const state = { name, child, result: null, output: null }
  state.exited = new Promise(resolveExit => {
    const settle = result => {
      if (state.result) return
      state.result = result
      resolveExit(result)
    }
    child.once("error", cause => settle({ error: cause.message }))
    child.once("exit", (code, signal) => settle({ code, signal }))
  })
  if (captureOutput) {
    state.output = createInterface({ input: child.stdout, crlfDelay: Infinity })
    child.stdin.on("error", () => {}) // EOF/exit races during shutdown are expected.
  }
  return state
}

const describe = processState => JSON.stringify(processState.result)
const alive = processState => {
  if (processState.result) throw Error(`${processState.name} da thoat: ${describe(processState)}`)
}

async function waitForRoot(processState) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    alive(processState)
    try {
      const response = await fetch(rootOrigin + "/v1/conversations", {
        signal: AbortSignal.timeout(1200), redirect: "error",
      })
      if (response.ok) {
        const packet = await response.json()
        if (Array.isArray(packet?.value) && packet.error === null) return
      }
    } catch { /* Root is still opening its Native/SQLite dependencies. */ }
    await sleep(250)
  }
  alive(processState)
  throw Error("Root khong san sang tai " + rootOrigin + " sau 30 giay")
}

function waitForChat(processState) {
  return new Promise((resolveReady, rejectReady) => {
    let done = false
    const finish = (error, url) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (error) rejectReady(error)
      else resolveReady(url)
    }
    const timer = setTimeout(() => finish(Error("Chat khong xuat chat_control_ready sau 45 giay")), 45000)
    processState.output.on("line", line => {
      let frame
      try { frame = JSON.parse(line) }
      catch { if (line.trim()) console.log(`[Chat] ${line}`); return }
      if (frame?.type !== "chat_control_ready") return
      const url = frame.url
      if (typeof url !== "string"
        || !/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/v1\/models$/.test(url)
        || new URL(url).port > 65535)
        return finish(Error("Chat tra ve URL listener khong hop le"))
      finish(null, url)
    })
    void processState.exited.then(() => finish(Error(`Chat thoat truoc khi san sang: ${describe(processState)}`)))
  })
}

async function forceKillTree(state) {
  if (!state || state.result || !state.child.pid) return
  if (process.platform === "win32") {
    await new Promise(resolveKill => {
      const killer = spawn("taskkill", ["/PID", String(state.child.pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore",
      })
      killer.once("error", resolveKill)
      killer.once("exit", resolveKill)
    })
  } else state.child.kill("SIGKILL")
}

async function stopOwned(state) {
  if (!state || state.result) return
  if (state.child.stdin?.writable && state.child.stdin !== process.stdin)
    state.child.stdin.end() // Root/Chat close Native and their storage cleanly.
  const finished = await Promise.race([state.exited.then(() => true),
    sleep(8000, undefined, { ref: false }).then(() => false)])
  if (!finished) {
    console.error(`[${state.name}] Qua han dong an toan; dung cay tien trinh do script tao.`)
    await forceKillTree(state)
    await Promise.race([state.exited, sleep(2000, undefined, { ref: false })])
    if (!state.result) state.child.kill()
  }
}

async function main() {
  if (process.argv.length > 2) {
    if (process.argv.length === 3 && ["--help", "-h"].includes(process.argv[2])) {
      console.log("node scripts/start-all.mjs\nTu dong khoi dong Root -> Chat -> Desktop; Ctrl+C de dung ca ba.")
      return
    }
    throw Error("Script khong can tham so. Su dung: node scripts/start-all.mjs")
  }
  validateBuild()
  if (await rootPortIsBusy())
    throw Error("Cong 8080 dang duoc su dung (co the Root cu con chay). Hay dong Root/Chat/Desktop cu truoc khi chay script; khong tu kill tien trinh khac.")

  const env = { ...process.env, HH_ROOT_API_HOST: "127.0.0.1",
    HH_ROOT_API_PORT: String(rootPort), HH_CHAT_HTTP_PORT: "0" }
  // This launcher is explicitly local; do not inherit an unrelated token,
  // remote listener address or TLS configuration from the parent terminal.
  for (const name of ["HH_ROOT_API_TOKEN", "HH_ROOT_TLS_CERT", "HH_ROOT_TLS_KEY",
    "HH_ROOT_PROVIDER_ORIGINS", "HH_CHAT_HOST_GRANT", "ELECTRON_RUN_AS_NODE"]) delete env[name]

  let rootProcess, chatProcess, desktopProcess
  let interrupted
  const cancelled = new Promise(resolveCancel => { interrupted = resolveCancel })
  const cancel = () => interrupted({ name: "signal" })
  process.once("SIGINT", cancel)
  process.once("SIGTERM", cancel)
  try {
    console.log("[Root] Khoi dong tai " + rootOrigin)
    rootProcess = start("Root", rootEntry, [], env, true)
    rootProcess.output.on("line", line => { if (line) console.log(`[Root] ${line}`) })
    await Promise.race([waitForRoot(rootProcess), cancelled.then(() => { throw Error("Da huy khoi dong") })])
    console.log("[Root] San sang")

    console.log("[Chat] Khoi dong, dang nhan cong tu dong...")
    chatProcess = start("Chat", chatEntry, ["--root-url", rootOrigin], env, true)
    const chatUrl = await Promise.race([waitForChat(chatProcess), cancelled.then(() => { throw Error("Da huy khoi dong") })])
    console.log("[Chat] San sang: " + chatUrl)

    const desktopArgs = ["--chat-model-url", chatUrl]
    if (env.HH_RUNTIME_CONFIG_PATH)
      desktopArgs.push("--runtime-config", env.HH_RUNTIME_CONFIG_PATH)
    if (env.HH_DESKTOP_PROFILE)
      desktopArgs.push("--profile", env.HH_DESKTOP_PROFILE)
    desktopProcess = start("Desktop", desktopEntry, desktopArgs, env)
    console.log("[Desktop] Da khoi dong. Dong Desktop hoac Ctrl+C de dung ca ba tien trinh.")
    const ended = await Promise.race([
      desktopProcess.exited.then(result => ({ name: "Desktop", result })),
      rootProcess.exited.then(result => ({ name: "Root", result })),
      chatProcess.exited.then(result => ({ name: "Chat", result })),
      cancelled,
    ])
    if (ended.name === "signal") return
    if (ended.name === "Desktop" && ended.result.code === 0) return
    throw Error(`${ended.name} ket thuc bat thuong: ${JSON.stringify(ended.result)}`)
  } finally {
    process.removeListener("SIGINT", cancel)
    process.removeListener("SIGTERM", cancel)
    // Desktop is a Node launcher for a native job owner; stop its *own* tree,
    // never any pre-existing process with a matching executable filename.
    if (desktopProcess && !desktopProcess.result) await forceKillTree(desktopProcess)
    await stopOwned(desktopProcess)
    await stopOwned(chatProcess)
    await stopOwned(rootProcess)
    console.log("[Stack] Da dung cac tien trinh do script tao.")
  }
}

void main().catch(cause => { console.error("[Stack] " + (cause?.message ?? String(cause))); process.exitCode = 1 })
