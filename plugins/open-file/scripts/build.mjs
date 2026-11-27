import { build } from "esbuild"
import { mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
const root = fileURLToPath(new URL("../", import.meta.url))
const outdir = resolve(root, "dist")
await rm(outdir, { recursive: true, force: true })
await mkdir(outdir, { recursive: true })
const common = { absWorkingDir: root, outdir, bundle: true, minify: true, target: "chrome130", logLevel: "info" }
await build({ ...common, entryPoints: { embedded: "src/panel/embedded.public.ts" }, platform: "browser", format: "iife" })
const runtime = await build({ ...common, metafile: true, entryPoints: { "embedded.runtime": "src/panel/index.tsx" }, platform: "browser", format: "esm",
  splitting: true, chunkNames: "chunks/[name]-[hash]", assetNames: "assets/[name]-[hash]",
  loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" } })
const sourceChunk = Object.entries(runtime.metafile.outputs).find(([, output]) => output.entryPoint?.endsWith("source_content.tsx"))?.[0]
if (!sourceChunk) throw Error("Pierre source renderer must remain lazy")
const sourceBundle = await readFile(resolve(root, sourceChunk), "utf8")
// Preserve Pierre custom-element registration and shadow-root styles, like GitHub's esbuild pipeline.
const allJs = await Promise.all(Object.keys(runtime.metafile.outputs).filter(path => path.endsWith(".js")).map(path => readFile(resolve(root, path), "utf8")))
if (!allJs.some(text => text.includes("adoptedStyleSheets")) || !allJs.some(text => text.includes("--diffs-font-fallback"))) throw Error("Pierre Shadow DOM styles missing")
if (!sourceBundle.includes("pierre-dark-vibrant")) throw Error("Source renderer theme missing")
await build({ ...common, entryPoints: { plugin: "src/plugin.public.ts" }, platform: "node", target: "node22",
  format: "cjs", outExtension: { ".js": ".cjs" }, minify: false })
await writeFile(resolve(outdir,"panel.html"),"<!doctype html>\n<html lang=\"vi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Open File</title><link rel=\"stylesheet\" href=\"./embedded.css\"><script defer src=\"./embedded.js\"></script></head><body data-hh-direct id=\"hh-extension-view\"></body></html>\n")
if ((await readFile(resolve(outdir, "embedded.js"))).byteLength > 12 * 1024) throw Error("Boot adapter exceeds 12 KiB")
if ((await readFile(resolve(outdir, "embedded.runtime.js"))).byteLength > 512 * 1024) throw Error("Heavy icon/Markdown data entered the initial UI runtime")
console.log("Open File built; Markdown/highlighting are split from first-paint runtime.")

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
