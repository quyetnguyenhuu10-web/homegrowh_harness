import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
const require = createRequire(import.meta.url)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const desktop = fileURLToPath(new URL("..", import.meta.url))
const child = spawn(resolve(desktop, "../../executable/job_owner.exe"), ["--", require("electron"), desktop, ...process.argv.slice(2)], {
  cwd: new URL("..", import.meta.url), env, stdio: "inherit",
})
child.on("error", error => { console.error(error); process.exitCode = 1 })
child.on("exit", code => { process.exitCode = code ?? 1 })
