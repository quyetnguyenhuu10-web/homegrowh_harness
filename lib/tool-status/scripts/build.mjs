import { copyFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(import.meta.url)
const compiler = resolve(require.resolve("typescript/package.json"), "../bin/tsc")
await rm(new URL("../dist/", import.meta.url), { recursive: true, force: true })
const result = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json"], {
  cwd: root, stdio: "inherit", windowsHide: true,
})
if (result.error) throw result.error
if (result.status !== 0) throw Error(`Tool Status compilation failed (exit ${result.status})`)
await copyFile(new URL("../tool_status.json", import.meta.url), new URL("../dist/tool_status.json", import.meta.url))
console.log("Tool Status SDK: ESM, declarations and rules in dist/")
