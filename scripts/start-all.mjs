/** Start independent local owners as one supervised Desktop stack.
 * Run from any directory: node D:/homegrowh_harness/scripts/start-all.mjs
 *
 * Root:    fixed loopback :8080, canonical SQLite and Native Session owner.
 * Chat:    ephemeral loopback port, reports chat_control_ready on stdout.
 * Desktop: receives that exact Chat URL; no manually configured grant/token.
 */
import { spawn, execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { createConnection } from "node:net"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { installedExecutable, installedBinDirectory } from "./runtime-install.mjs"
import { prepareManualLaunchRuntime, prepareDesktopConversationConfig } from "./native-bootstrap.mjs"
import { backendLaunchConfig, backendExecutablePaths, prepareManualLaunchStorage } from "./backend-launch-config.mjs"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const rootPort = Number(process.env.HH_ROOT_API_PORT ?? 8080)
if (!Number.isSafeInteger(rootPort) || rootPort < 1 || rootPort > 65535)
  throw Error("Invalid HH_ROOT_API_PORT for the local Root listener")
const rootOrigin = `http://127.0.0.1:${rootPort}`
const { rootEntry, chatEntry } = backendExecutablePaths(root, process.env)
const desktopEntry = resolve(root, "host/desktop/scripts/start.mjs")
const hostRuntimeEntry = resolve(root, process.env.HH_HOST_RUNTIME_EXECUTABLE ?? `host/runtime/target/release/hh-host-runtime${process.platform === "win32" ? ".exe" : ""}`)
const vendorEntry = resolve(root, process.env.HH_VENDOR_EXECUTABLE ??
  `vendor-backend/target/release/hh-vendor-backend${process.platform === "win32" ? ".exe" : ""}`)
const vendorConfig = resolve(root, process.env.HH_VENDOR_CONFIG ?? "vendor-backend/vendor.toml")

function validateBuild(checkBackends = false) {
  const required = [
    ["Rust Root", rootEntry, "cargo build --locked --release --manifest-path session-backend/Cargo.toml --target-dir session-backend/build"],
    ["Rust Chat", chatEntry, "cargo build --locked --release --manifest-path workspace-backend/Cargo.toml --target-dir workspace-backend/build"],
    ...(!checkBackends ? [["Chat renderer", "plugins/chat-workspace/dist/desktop/index.html",
      "npm --prefix host/desktop run build:js"]] : []),
    ...(!checkBackends ? [["Desktop", "host/desktop/dist/main.cjs", "npm --prefix host/desktop run build:js"]] : []),
  ]
  for (const [owner, path, command] of required) {
    if (!existsSync(resolve(root, path)))
      throw Error(`${owner} chua build (${path}). Chay: ${command}`)
  }
  if (!checkBackends) {
    const jobOwner = installedExecutable("job_owner_host.exe")
    if (!existsSync(jobOwner))
      throw Error(`Thieu Native Job Owner: ${jobOwner}. Hay build/cai dat Native truoc.`)
  }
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

function start(name, executable, args, env, captureOutput = false, cwd = root) {
  const child = spawn(executable, args, {
    cwd, env, windowsHide: true,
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
// Optional, one-shot OS evidence for the physical Windows acceptance test.
// This is supervisor diagnostics, never backend readiness or business logic.
function auditBackendProcessTree(rootProcess, chatProcess) {
  if (process.platform !== "win32") throw Error("Windows process-tree audit requires Windows")
  const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$all = @(Get-CimInstance Win32_Process)
$ids = @(${process.pid})
do {
  $next = @($all | Where-Object { $_.ProcessId -ne $PID -and $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId })
  $ids += $next
} while ($next.Count -gt 0)
$tree = @($all | Where-Object { $ids -contains $_.ProcessId } | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath)
ConvertTo-Json -InputObject $tree -Compress`
  const tree = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", timeout: 15000, windowsHide: true,
  }))
  for (const [owner, expected] of [[rootProcess, rootEntry], [chatProcess, chatEntry]]) {
    const row = tree.find(row => row.ProcessId === owner.child.pid)
    if (!row || row.ParentProcessId !== process.pid || !row.ExecutablePath || resolve(row.ExecutablePath).toLowerCase() !== expected.toLowerCase())
      throw Error(`OS process-tree audit cannot verify ${owner.name}`)
  }
  if (tree.some(row => row.ProcessId !== process.pid && /^(node|bun|electron)(\.exe)?$/i.test(row.Name)))
    throw Error("Unexpected JS backend process in isolated backend tree")
  console.log(JSON.stringify({ type: "stack_backend_process_tree", supervisorPid: process.pid, tree }))
}
function waitForReady(processState, type, validate, timeout) {
  return new Promise((resolveReady, rejectReady) => {
    let done = false
    const finish = (error, url) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (error) rejectReady(error)
      else resolveReady(url)
    }
    const timer = setTimeout(() => finish(Error(`${processState.name} khong xuat ${type} truoc deadline`)), timeout)
    processState.output.on("line", line => {
      let frame
      try { frame = JSON.parse(line) }
      catch { if (line.trim()) console.log(`[${processState.name}] ${line}`); return }
      if (frame?.type !== type) return
      const url = frame.url
      if (typeof url !== "string" || !validate(url))
        return finish(Error(`${processState.name} tra ve URL listener khong hop le`))
      finish(null, url)
    })
    void processState.exited.then(() => finish(Error(`${processState.name} thoat truoc khi san sang: ${describe(processState)}`)))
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
  const checkBackends = process.argv.length === 3 && process.argv[2] === "--check-backends"
  const checkDesktop = process.argv.length === 3 && process.argv[2] === "--check-desktop"
  const isolatedCheck = checkBackends || checkDesktop
  const flags = process.argv.slice(2)
  const workspaceFrontend = flags.length === 1 && flags[0] === "--workspace-frontend"
  const backendsOnly = flags.length === 1 && flags[0] === "--backends-only"
  if (flags.length === 1 && ["--help", "-h"].includes(flags[0])) {
    console.log("node scripts/start-all.mjs\nVendor -> Session -> Workspace -> Host Runtime (Rust) -> Desktop; Ctrl+C de dung stack.\n--backends-only: khoi dong dich vu, khong mo Desktop.\n--check-backends: kiem tra backend doc lap.\n--check-desktop: kiem tra Electron an voi profile rieng.")
    return
  }
  if (flags.length && !checkBackends && !checkDesktop && !backendsOnly && !workspaceFrontend)
    throw Error("Su dung: node scripts/start-all.mjs --help")
  if (isolatedCheck && !["HH_ROOT_DATABASE", "HH_CHAT_WORKSPACE_ROOT", "HH_CHAT_INITIAL_REPOSITORY", ...(!checkBackends ? ["HH_DESKTOP_PROFILE"] : [])].every(name => process.env[name]))
    throw Error("Backend check requires explicitly isolated database, workspace and repository paths")
  validateBuild(checkBackends || backendsOnly)
  if (!checkBackends && !existsSync(hostRuntimeEntry))
    throw Error("Rust Host Runtime chua build. Chay: cargo build --locked --release --manifest-path host/runtime/Cargo.toml")
  if (await rootPortIsBusy())
    throw Error(`Cong ${rootPort} dang duoc su dung (co the Root cu con chay). Hay dong Root/Chat/Desktop cu truoc khi chay script; khong tu kill tien trinh khac.`)

  const env = { ...process.env, HH_ROOT_API_HOST: "127.0.0.1",
    HH_ROOT_API_PORT: String(rootPort), HH_CHAT_HTTP_PORT: "0" }
  // This launcher is explicitly local; do not inherit an unrelated token,
  // remote listener address or TLS configuration from the parent terminal.
  for (const name of ["HH_ROOT_API_TOKEN", "HH_ROOT_TLS_CERT", "HH_ROOT_TLS_KEY",
    "HH_ROOT_PROVIDER_ORIGINS", "HH_CHAT_HOST_GRANT", "HH_CHAT_EXTENSION_HOST_TOKEN",
    "HH_CHAT_EXTENSION_HOST_URL", "HH_HOST_RUNTIME_URL", "HH_HOST_RUNTIME_TOKEN", "HH_HOST_RUNTIME_WEB_TOKEN",
    "HH_WORKSPACE_FRONTEND_URL","HH_WORKSPACE_FRONTEND_CONTROL_TOKEN","HH_VENDOR_FRONTEND_ORIGIN","HH_VENDOR_FRONTEND_GRANT","HH_CODEX_FRONTEND_GRANT","HH_ANTIGRAVITY_FRONTEND_GRANT","ELECTRON_RUN_AS_NODE"]) delete env[name]

  if (!isolatedCheck) {
    prepareManualLaunchStorage(root, env)
    await prepareManualLaunchRuntime(root, env, installedBinDirectory())
  }

  // Configuration belongs to each owner. Separate copies of compatible
  // runtime/protocol definitions must not be required to have identical paths.
  const { rootInstallation, chatInstallation, rootRuntime, chatRuntime,
    rootRegistry, chatRegistry, rootCwd, chatCwd, desktopRuntime } = backendLaunchConfig(root, env)
  env.HH_RUNTIME_CONFIG_PATH = desktopRuntime
  if (!isolatedCheck && !backendsOnly)
    await prepareDesktopConversationConfig(root, desktopRuntime, env.HH_ROOT_DATABASE)
  const token = randomBytes(32).toString("hex")
  if (!checkBackends) env.HH_CHAT_EXTENSION_HOST_TOKEN = randomBytes(32).toString("hex")
  // Avoid providing the peer's filesystem locators to either business process.
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !key.startsWith("HH_ROOT_") && !key.startsWith("HH_CHAT_") && !key.startsWith("HH_VENDOR_") && key !== "HH_RUNTIME_CONFIG_PATH"))
  const rootEnv = { ...inherited, HH_ROOT_API_TOKEN: token }
  const chatEnv = { ...inherited, ...Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("HH_CHAT_"))),
    HH_ROOT_API_TOKEN: token, HH_CHAT_APP_ROOT: chatInstallation,
    HH_CHAT_RUNTIME_PATH: chatRuntime, HH_CHAT_PROTOCOL_PATH: chatRegistry }
  if (!checkBackends && env.HH_CHAT_APP_ROOT === undefined && chatEnv.HH_CHAT_RENDERER_ASSETS === undefined)
    chatEnv.HH_CHAT_RENDERER_ASSETS = resolve(root, "plugins/chat-workspace/dist/desktop")
  const rootArgs = ["--installation", rootInstallation,
    "--host", "127.0.0.1", "--port", String(rootPort), "--supervised", "true",
    "--runtime-config", rootRuntime, "--protocol-registry", rootRegistry]
  if (env.HH_ROOT_DATABASE) rootArgs.push("--database-root", resolve(root, env.HH_ROOT_DATABASE))
  if (env.HH_ROOT_CATALOG_DB) rootArgs.push("--catalog-db", resolve(root, env.HH_ROOT_CATALOG_DB))
  if (env.HH_ROOT_MAX_REQUEST_RETRIES !== undefined)
    rootArgs.push("--max-request-retries", env.HH_ROOT_MAX_REQUEST_RETRIES)

  let rootProcess, chatProcess, vendorProcess, desktopProcess, hostProcess, frontendProcess

  let interrupted
  const cancelled = new Promise(resolveCancel => { interrupted = resolveCancel })
  const cancel = () => interrupted({ name: "signal" })
  process.once("SIGINT", cancel)
  process.once("SIGTERM", cancel)
  try {
    // Keep isolated Root/Chat verification independent of Vendor and its data.
    if (!isolatedCheck) {
      if (env.HH_VENDOR_URL) {
        const url = new URL(env.HH_VENDOR_URL)
        if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
            !(url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)) ||
            typeof env.HH_VENDOR_CONTROL_GRANT !== "string" || env.HH_VENDOR_CONTROL_GRANT.length < 32)
          throw Error("Explicit Vendor requires HTTPS (or loopback HTTP) origin and control grant")
      } else {
        if (!existsSync(vendorEntry)) throw Error("Rust Vendor chua build. Chay: cargo build --locked --release --manifest-path vendor-backend/Cargo.toml")
        const controlGrant = randomBytes(32).toString("hex")
        console.log("[Vendor] Khoi dong Rust Vendor Backend...")
        vendorProcess = start("Vendor", vendorEntry, ["--config", vendorConfig, "--supervised"], inherited, true, resolve(root, "vendor-backend"))
        const ready = waitForReady(vendorProcess, "vendor_control_ready", url => {
          try { const u = new URL(url); return ["http:", "https:"].includes(u.protocol) && ["127.0.0.1", "[::1]"].includes(u.hostname) && u.pathname === "/" && !u.username && !u.password && !u.search && !u.hash }
          catch { return false }
        }, 30000)
        vendorProcess.child.stdin.write(JSON.stringify({ control_grant: controlGrant }) + "\n")
        env.HH_VENDOR_URL = await Promise.race([ready, cancelled.then(() => { throw Error("Da huy khoi dong") })])
        env.HH_VENDOR_CONTROL_GRANT = controlGrant
        console.log("[Vendor] San sang: " + env.HH_VENDOR_URL)
      }
    } else {
      delete env.HH_VENDOR_URL
      delete env.HH_VENDOR_CONTROL_GRANT
    }
    console.log("[Root] Khoi dong tai " + rootOrigin)
    rootProcess = start("Root", rootEntry, rootArgs, rootEnv, true, rootCwd)
    await Promise.race([waitForReady(rootProcess, "root_control_ready", url => url === rootOrigin, 30000), cancelled.then(() => { throw Error("Da huy khoi dong") })])
    console.log("[Root] San sang")
    console.log(JSON.stringify({ type: "stack_backend_ready", owner: "Root", pid: rootProcess.child.pid, executable: rootEntry, cwd: rootCwd, url: rootOrigin }))

    console.log("[Chat] Khoi dong, dang nhan cong tu dong...")
    chatProcess = start("Chat", chatEntry, ["--root-url", rootOrigin], chatEnv, true, chatCwd)
    const chatUrl = await Promise.race([waitForReady(chatProcess, "chat_control_ready", url => {
      const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/v1\/models$/.exec(url)
      return !!match && Number(match[1]) <= 65535 && Number(match[1]) !== 80
    }, 45000),
      cancelled.then(() => { throw Error("Da huy khoi dong") }),
      rootProcess.exited.then(() => { throw Error(`Root thoat truoc khi Chat san sang: ${describe(rootProcess)}`) })])
    console.log("[Chat] San sang: " + chatUrl)
    console.log(JSON.stringify({ type: "stack_backend_ready", owner: "Chat", pid: chatProcess.child.pid, executable: chatEntry, cwd: chatCwd, url: chatUrl }))

    if (checkBackends) {
      const response = await fetch(new URL("/v1/chat/requests", chatUrl), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method: "bootstrap" } }),
        signal: AbortSignal.timeout(30000), redirect: "error",
      })
      const packet = await response.json()
      if (!response.ok || packet.error !== null || !Array.isArray(packet.value?.models)
        || (!packet.value?.selectedId && !packet.value?.newChatRepositoryPath))
        throw Error(`Rust Chat bootstrap failed (HTTP ${response.status}): ${packet.error?.message ?? "invalid bootstrap result"}`)
      console.log(`[Stack] Actual Rust backend bootstrap PASS (${packet.value.models.length} models)`)
      if (process.env.HH_BACKEND_PROCESS_TREE_AUDIT === "1") auditBackendProcessTree(rootProcess, chatProcess)
      return
    }

    {
      const hostToken = randomBytes(32).toString("hex")
      const frontendToken=randomBytes(32).toString("hex")
      const vendorGrants={HH_CODEX_FRONTEND_GRANT:randomBytes(32).toString("hex"),HH_ANTIGRAVITY_FRONTEND_GRANT:randomBytes(32).toString("hex")}
      frontendProcess=start("Chat Frontend",process.execPath,[
        resolve(root,"workspace-frontend/server.mjs"),"--workspace-url",new URL("/chat/index.html",chatUrl).href,
        "--assets",resolve(root,"workspace-frontend/dist"),"--control-token",frontendToken,"--supervised","--service-ready"
      ],{...inherited,...vendorGrants},true)
      const frontendUrl=await Promise.race([waitForReady(frontendProcess,"workspace_frontend_ready",value=>{
        try{const url=new URL(value);return url.protocol==="http:"&&url.hostname==="127.0.0.1"&&!!url.port&&url.pathname==="/chat-container.html"&&!!url.searchParams.get("cap")}catch{return false}
      },15000),cancelled.then(()=>{throw Error("Da huy khoi dong")})])
      env.HH_WORKSPACE_FRONTEND_URL=frontendUrl
      env.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN=frontendToken
      console.log("[Chat Frontend] San sang: "+new URL(frontendUrl).origin)
      const hostEnv = { ...env, HH_HOST_RUNTIME_TOKEN: hostToken, ...vendorGrants, HH_VENDOR_FRONTEND_ORIGIN:new URL(frontendUrl).origin }
      delete hostEnv.HH_WORKSPACE_FRONTEND_URL
      delete hostEnv.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN
      const hostArgs = ["--root", root, "--node", process.execPath, "--chat-model-url", chatUrl, "--runtime-config", desktopRuntime]
      if (env.HH_DESKTOP_PROFILE) hostArgs.push("--profile", env.HH_DESKTOP_PROFILE)
      console.log("[Host Runtime] Khoi dong Rust doc lap...")
      hostProcess = start("Host Runtime", hostRuntimeEntry, hostArgs, hostEnv, true)
      const hostUrl = await Promise.race([waitForReady(hostProcess, "host_runtime_ready", value => {
        const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/v1\/host\/request$/.exec(value)
        return !!match && Number(match[1]) <= 65535
      }, 60000), cancelled.then(() => { throw Error("Da huy khoi dong") }),
      chatProcess.exited.then(() => { throw Error("Chat thoat truoc khi Host Runtime san sang") }),
      rootProcess.exited.then(() => { throw Error("Root thoat truoc khi Host Runtime san sang") })])
      console.log("[Host Runtime] San sang: " + hostUrl)
      env.HH_HOST_RUNTIME_URL = hostUrl
      env.HH_HOST_RUNTIME_TOKEN = hostToken
      // Desktop receives only the private Runtime client grant, never the
      // Workspace attachment credential or the Vendor controller credential.
      delete env.HH_CHAT_EXTENSION_HOST_TOKEN
      delete env.HH_VENDOR_CONTROL_GRANT
    }
    if (backendsOnly) {
      console.log("[Stack] Vendor, Root, Chat va Host Runtime san sang; khong khoi dong Desktop.")
      const ended = await Promise.race([
        rootProcess.exited.then(result => ({ name: "Root", result })),
        chatProcess.exited.then(result => ({ name: "Chat", result })),
        hostProcess.exited.then(result => ({ name: "Host Runtime", result })),
        frontendProcess.exited.then(result => ({ name: "Chat Frontend", result })),
        ...(vendorProcess ? [vendorProcess.exited.then(result => ({ name: "Vendor", result }))] : []),
        cancelled,
      ])
      if (ended.name === "signal") return
      throw Error(`${ended.name} ket thuc bat thuong: ${JSON.stringify(ended.result)}`)
    }

    const desktopArgs = ["--supervised-desktop"]
    if (workspaceFrontend) desktopArgs.push("--workspace-frontend")
    if (checkDesktop) desktopArgs.push("--hidden", "--startup-check")
    if (env.HH_RUNTIME_CONFIG_PATH)
      desktopArgs.push("--runtime-config", env.HH_RUNTIME_CONFIG_PATH)
    if (env.HH_DESKTOP_PROFILE)
      desktopArgs.push("--profile", env.HH_DESKTOP_PROFILE)
    desktopArgs.push("--chat-model-url", chatUrl)
    desktopProcess = start("Desktop", process.execPath, [desktopEntry, ...desktopArgs], env, true)
    console.log("[Desktop] Dang khoi dong Electron...")
    await Promise.race([waitForReady(desktopProcess, "desktop_control_ready", url => url === new URL("/chat/index.html", chatUrl).href, 30000),
      cancelled.then(() => { throw Error("Da huy khoi dong") }),
      rootProcess.exited.then(() => { throw Error(`Root thoat truoc khi Desktop san sang: ${describe(rootProcess)}`) }),
      chatProcess.exited.then(() => { throw Error(`Chat thoat truoc khi Desktop san sang: ${describe(chatProcess)}`) })])
    console.log(checkDesktop ? "[Desktop] Actual Electron renderer bootstrap PASS" : "[Desktop] Da khoi dong. Dong Desktop hoac Ctrl+C de dung stack.")
    const servicesEnded = [
      rootProcess.exited.then(result => ({ name: "Root", result })),
      chatProcess.exited.then(result => ({ name: "Chat", result })),
      ...(hostProcess ? [hostProcess.exited.then(result => ({ name: "Host Runtime", result }))] : []),
      ...(frontendProcess ? [frontendProcess.exited.then(result => ({ name: "Chat Frontend", result }))] : []),
      ...(vendorProcess ? [vendorProcess.exited.then(result => ({ name: "Vendor", result }))] : []),
      cancelled,
    ]
    const ended = await Promise.race([
      desktopProcess.exited.then(result => ({ name: "Desktop", result })),
      ...servicesEnded,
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

    await stopOwned(hostProcess)
    await stopOwned(frontendProcess)
    await stopOwned(chatProcess)
    await stopOwned(rootProcess)
    await stopOwned(vendorProcess)
    if (isolatedCheck && [hostProcess, frontendProcess, chatProcess, rootProcess].some(state => state && state.result?.code !== 0))
      throw Error("Backend check did not shut down cleanly")
    console.log("[Stack] Da dung cac tien trinh do script tao.")
  }
}

void main().catch(cause => { console.error("[Stack] " + (cause?.message ?? String(cause))); process.exitCode = 1 })
