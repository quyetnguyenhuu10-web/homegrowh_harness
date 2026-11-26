import { spawn } from "node:child_process"
import { mkdirSync, appendFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"
const require = createRequire(import.meta.url)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const desktop = fileURLToPath(new URL("..", import.meta.url))
const args = process.argv.slice(2)
env.HH_WORKSPACE_FRONTEND_NODE = process.execPath
// Reproduced on Windows: the URL-valued Chat option followed by other
// options caused Electron to exit with DWORD -1 before the main bundle.
// Keep the Chat endpoint as the final pair, including direct callers.
const endpointIndex = args.indexOf("--chat-model-url")
if (endpointIndex !== -1) {
  if (!args[endpointIndex + 1] || args[endpointIndex + 1].startsWith("--"))
    throw Error("Missing --chat-model-url value")
  args.push(...args.splice(endpointIndex, 2))
}
const profileIndex = args.indexOf("--profile")
if (profileIndex !== -1 && (!args[profileIndex + 1] || args[profileIndex + 1].startsWith("--")))
  throw Error("Missing --profile value")
const profile = resolve(profileIndex === -1 ? resolve(desktop, ".local/profile") : args[profileIndex + 1])
mkdirSync(profile, { recursive: true })
const log = resolve(profile, "desktop-launch-errors.log")
const chromiumLog = resolve(profile, "chromium-launch.log")
const owner = installedExecutable("job_owner_host.exe")
const electron = require("electron")
// A Windows GUI child can lose its inherited console handles when launched
// from a hidden Node supervisor or a terminal without an attached console.
// Give Job Owner real pipe handles and forward diagnostics instead.
env.ELECTRON_ENABLE_LOGGING ??= "1"
env.ELECTRON_LOG_FILE ??= chromiumLog
let diagnostic = ""
const remember = bytes => { diagnostic = (diagnostic + String(bytes)).slice(-32768) }
const child = spawn(owner, ["--", electron, desktop, ...args], {
  cwd: new URL("..", import.meta.url), env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
})
child.stdout.on("data", bytes => { remember(bytes); process.stdout.write(bytes) })
child.stderr.on("data", bytes => { remember(bytes); process.stderr.write(bytes) })
let spawnError
child.once("error", error => { spawnError = error; remember(error.message); console.error(error) })
child.once("close", (code, signal) => {
  if (spawnError || code !== 0) {
    const status = `[Desktop] Job Owner ${owner}; Electron ${electron}; exit=${code}, signal=${signal ?? "none"}`
    try { appendFileSync(log, `\n${new Date().toISOString()} ${status}\n${diagnostic}\n`, "utf8") }
    catch (error) { console.error("Cannot save Desktop launch diagnostics:", error.message) }
    console.error(`${status}\n[Desktop] Diagnostics: ${log}; Chromium: ${chromiumLog}`)
    process.exitCode = 1
  } else process.exitCode = 0
})
