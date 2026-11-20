import { readdir, copyFile, mkdir, rm, writeFile } from "node:fs/promises"
import { resolve, extname } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"

const root = fileURLToPath(new URL("..", import.meta.url))
const require = createRequire(import.meta.url)
const compiler = resolve(require.resolve("typescript/package.json"), "../bin/tsc")
await rm(resolve(root, "dist"), { recursive: true, force: true })
const result = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json"], {
  cwd: root, stdio: "inherit", windowsHide: true,
})
if (result.error) throw result.error
if (result.status !== 0) throw Error(`Chat UI compilation failed (exit ${result.status})`)
// Preserve component-relative asset paths in the installed artifact. No runtime
// transpiler or consumer knowledge of this repository's source layout is needed.
async function assets(source, output) {
  await mkdir(output, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name === "demo") continue
    const from = resolve(source, entry.name), to = resolve(output, entry.name)
    if (entry.isDirectory()) await assets(from, to)
    else if (![".ts", ".tsx"].includes(extname(entry.name)) || entry.name.endsWith(".d.ts"))
      await copyFile(from, to)
  }
}
await assets(resolve(root, "src"), resolve(root, "dist"))
// The SDK renders its own first-paint skeleton once, at artifact build time.
// Consuming applications import only the packaged HTML: no runtime React SSR,
// no cross-package require() into the SDK's private node_modules directory.
const render = spawnSync("bun", ["-e", `
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server.browser"
import { DesktopSkeleton } from "./dist/presentation/chat_container/skeleton.public.js"
process.stdout.write(renderToStaticMarkup(createElement(DesktopSkeleton)))
process.exit(0)
`], { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024 })
if (render.error) throw render.error
if (render.status !== 0 || !render.stdout.includes("hh-startup-skeleton"))
  throw Error(`Chat UI skeleton render failed (exit ${render.status}): ${render.stderr}`)
await writeFile(resolve(root, "dist/desktop-skeleton.html"), render.stdout)
console.log("Chat UI SDK: compiled ESM, declarations and assets in dist/")
