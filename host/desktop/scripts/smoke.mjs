import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"
const require = createRequire(import.meta.url)
const desktop = fileURLToPath(new URL("..", import.meta.url))
const storage = resolve(desktop, `../../.verify-audit/desktop-smoke-${process.pid}`)
await mkdir(storage, { recursive: true })
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(installedExecutable("job_owner.exe"), ["--", require("electron"), desktop,
  process.argv.includes("--clipboard") ? "--smoke-clipboard" : process.argv.includes("--close-startup") ? "--smoke-close-startup" : "--smoke", "--profile", resolve(storage, "profile"),
  "--workspace", resolve(desktop, "../.."), "--db-root", resolve(storage, "db")],
  { cwd: desktop, env, windowsHide: true, stdio: "inherit" })
const timer = setTimeout(() => { console.error("Electron smoke timed out"); child.kill() }, 45000)
child.on("error", error => { clearTimeout(timer); console.error(error); process.exitCode = 1 })
child.on("exit", code => { clearTimeout(timer); process.exitCode = code ?? 1 })
