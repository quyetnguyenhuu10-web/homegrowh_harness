import { copyFile, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = fileURLToPath(new URL("../", import.meta.url))
const compiler = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url))
await rm(new URL("../dist/", import.meta.url), { recursive: true, force: true })
const result = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json"], {
  cwd: root, stdio: "inherit", windowsHide: true,
})
if (result.error) throw result.error
if (result.status !== 0) throw Error(`Parse Token compilation failed (exit ${result.status})`)
// Ship the same rules used by unit tests and the Lean reference interpreter.
await copyFile(new URL("../src/token.json", import.meta.url), new URL("../dist/token.json", import.meta.url))
console.log("Parse Token SDK: ESM, declarations and rules in dist/")
