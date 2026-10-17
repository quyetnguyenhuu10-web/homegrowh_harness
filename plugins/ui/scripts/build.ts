import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
const root = resolve(import.meta.dir, "..")
const outdir = resolve(root, "dist")
await mkdir(outdir, { recursive: true })
const result = await Bun.build({
  entrypoints: [resolve(root, "demo/main.tsx")],
  outdir,
  target: "browser",
  splitting: false,
  minify: false,
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
const js = result.outputs.find((item) => item.kind === "entry-point" && item.path.endsWith(".js"))
if (!js) throw Error("Renderer JS output is missing")
const css = result.outputs.find((item) => item.path.endsWith(".css"))
let html = await readFile(resolve(root, "demo/index.html"), "utf8")
html = html.replace("./main.tsx", "./" + basename(js.path))
if (css) html = html.replace("</head>", `<link rel="stylesheet" href="./${basename(css.path)}"></head>`)
await writeFile(resolve(outdir, "index.html"), html)
await copyFile(resolve(root, "demo/computer-observation.png"), resolve(outdir, "computer-observation.png"))
console.log("Standalone renderer built:", outdir)
