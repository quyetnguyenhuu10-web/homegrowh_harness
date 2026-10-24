import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DesktopSkeleton } from "../../../package/chat-workspace/src/presentation/chat_container/skeleton.public.js"

/** UI-owned executable renderer, consumed by Electron as an isolated page. */
const root = resolve(import.meta.dir, ".."), outdir = resolve(root, "dist/desktop")
const ui = resolve(root, "../../package/chat-workspace/src/ui")
// Keep the public descriptor as a standard Node-loadable ESM module.
// Do not use Bun's runtime-specific CommonJS wrapper.
await mkdir(resolve(root, "dist"), { recursive: true })
// Never leave chunks from an older layout in the served asset directory. A
// stale CSS chunk can be discovered by a new dynamic import and override the
// current Host/plugin ownership styles.
await rm(outdir, { recursive: true, force: true })
const pluginSource = await readFile(resolve(root, "src/plugin.public.ts"), "utf8")
const compiler = new Bun.Transpiler({ loader: "ts", target: "node" })
await writeFile(resolve(root, "dist/plugin.mjs"), compiler.transformSync(pluginSource))
await mkdir(outdir, { recursive: true })
const boot = await Bun.build({ entrypoints: [resolve(ui, "embedded.ts")],
  outdir, target: "browser", format: "iife", minify: false,
  naming: { entry: "[name].[ext]", asset: "assets/[name]-[hash].[ext]" },
  define: { __CHAT_WORKSPACE_BOOT__: JSON.stringify(renderToStaticMarkup(createElement(DesktopSkeleton))) } })
if (!boot.success) { for (const log of boot.logs) console.error(log); process.exit(1) }
const result = await Bun.build({ entrypoints: [resolve(ui, "runtime.public.tsx")],
  outdir, target: "browser", format: "esm", splitting: true, minify: false,
  naming: { entry: "[name].[ext]", chunk: "chunks/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
  define: { "process.env.NODE_ENV": JSON.stringify("production"),
    __CHAT_WORKSPACE_BOOT__: JSON.stringify(renderToStaticMarkup(createElement(DesktopSkeleton))) } })
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
const script = result.outputs.find(item => item.kind === "entry-point" && item.path.endsWith(".js"))
const styles = result.outputs.filter(item => item.path.endsWith(".css"))
if (!script || !styles.length) throw Error("Desktop UI build is missing JavaScript or styles")
let html = await readFile(resolve(ui, "index.html"), "utf8")
html = html.replace('<script type="module" src="./app.js"></script>', "")
  .replace('<link rel="stylesheet" href="./app.css"/>', "")
  .replace('<div id="desktop-startup" class="desktop-startup" role="status" aria-label="Đang khởi động Homegrowth Harness"><!--desktop-skeleton--></div>', "")
await writeFile(resolve(outdir, "index.html"), html)
await copyFile(resolve(ui, "homegrowth_harness.svg"), resolve(outdir, "homegrowth_harness.svg"))
console.log("Desktop UI runtime:", outdir)
