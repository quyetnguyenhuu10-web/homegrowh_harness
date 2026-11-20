import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL(".", import.meta.url))
const binary = resolve(root, "../../host/desktop/node_modules/electron/dist/electron.exe")
if (!existsSync(binary)) throw new Error("Electron binary not found: " + binary)
const modes = process.argv[2] === "both" ? ["current", "isolated"] : [process.argv[2]]
if (!modes.every(mode => ["current", "isolated"].includes(mode)))
  throw new Error("Usage: node launch.mjs current|isolated|both")
for (const mode of modes) {
  const child = spawn(binary, [resolve(root, "main.cjs"), "--mode=" + mode,
    ...(modes.length === 2 ? ["--tile"] : [])], {
    cwd: root, detached: true, stdio: "ignore", windowsHide: false,
  })
  child.unref()
  console.log(mode + ": launched Electron PID " + child.pid)
}
