import { mkdir, readFile, writeFile } from "node:fs/promises"
import { build } from "esbuild"
import { basename, resolve } from "node:path"
import { servePreview } from "./preview-server.shared_leaf.ts"

const root = resolve(import.meta.dirname, "..")
const output = resolve(root, "dist/mcp-demo")
await mkdir(output, { recursive: true })
const result = await build({
  entryPoints: [resolve(root, "src/panel_mcp/demo/main.tsx")],
  outdir: output, bundle: true, platform: "browser", target: "chrome130",
  format: "esm", splitting: false, metafile: true,
  entryNames: "[name]", assetNames: "assets/[name]-[hash]",
  loader: { ".svg": "file", ".png": "file", ".woff2": "file",
    ".woff": "file", ".ttf": "file" },
})
const entries = Object.entries(result.metafile.outputs)
const js = entries.find(([path, meta]) => path.endsWith("main.js") && meta.entryPoint)
if (!js) throw Error("MCP demo JavaScript bundle is missing")
const css = entries.find(([path]) => path.endsWith("main.css"))
let html = await readFile(resolve(root, "src/panel_mcp/demo/index.html"), "utf8")
html = html.replace("./main.tsx", `./${basename(js[0])}`)
if (css) html = html.replace("</head>",
  `<link rel="stylesheet" href="./${basename(css[0])}"></head>`)
await writeFile(resolve(output, "index.html"), html)
if (process.argv.includes("--build-only")) {
  console.log("MCP panel demo built:", output)
} else {
  console.log("MCP panel demo:", await servePreview(output, 3093))
}
