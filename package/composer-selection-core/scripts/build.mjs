import { rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import "./check-source.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true })
const compiler = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url))
const result = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json"], { cwd: root, stdio: "inherit", windowsHide: true })
if (result.error) throw result.error
if (result.status !== 0) throw Error(`composer-selection-core SDK build failed (exit ${result.status})`)
