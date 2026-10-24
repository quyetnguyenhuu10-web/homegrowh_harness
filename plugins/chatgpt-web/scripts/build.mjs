import { mkdir, readFile, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const out = resolve(root, "dist")
await mkdir(out, { recursive: true })
const bundle = spawnSync("bun", ["build", "src/panel/embedded.ts", "--target=browser",
  "--format=iife", "--outfile=dist/embedded.js"], { cwd: root, windowsHide: true,
  stdio: "inherit" })
if (bundle.error) throw bundle.error
if (bundle.status !== 0) process.exit(bundle.status ?? 1)
for (const name of ["embedded.css", "panel.html"])
  await writeFile(resolve(out, name), await readFile(resolve(root, "src/panel", name)))
console.log("ChatGPT Web setup panel built:", out)
