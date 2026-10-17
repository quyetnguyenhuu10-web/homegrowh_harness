import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"

/** UI-owned executable renderer, consumed by Electron as an isolated page. */
const root = resolve(import.meta.dir, ".."), outdir = resolve(root, "dist/desktop")
await mkdir(outdir, { recursive: true })
const result = await Bun.build({ entrypoints: [resolve(root, "src/desktop/runtime.public.tsx")],
  outdir, target: "browser", splitting: false, minify: false,
  define: { "process.env.NODE_ENV": JSON.stringify("production") } })
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
const script = result.outputs.find(item => item.kind === "entry-point" && item.path.endsWith(".js"))
const style = result.outputs.find(item => item.path.endsWith(".css"))
if (!script || !style) throw Error("Desktop UI build is missing JavaScript or styles")
let html = await readFile(resolve(root, "src/desktop/index.html"), "utf8")
html = html.replace("./app.js", `./${basename(script.path)}`).replace("./app.css", `./${basename(style.path)}`)
await writeFile(resolve(outdir, "index.html"), html)
await copyFile(resolve(root, "src/desktop/homegrowth_harness.svg"), resolve(outdir, "homegrowth_harness.svg"))
console.log("Desktop UI runtime:", outdir)
