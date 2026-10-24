import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const output = resolve(root, "dist/mcp-demo")
await mkdir(output, { recursive: true })
const result = await Bun.build({
  entrypoints: [resolve(root, "src/panel_mcp/demo/main.tsx")],
  outdir: output,
  target: "browser",
  splitting: false,
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
const js = result.outputs.find(file => file.kind === "entry-point" && file.path.endsWith(".js"))
if (!js) throw new Error("MCP demo JavaScript bundle is missing")
const css = result.outputs.find(file => file.path.endsWith(".css"))
let html = await readFile(resolve(root, "src/panel_mcp/demo/index.html"), "utf8")
html = html.replace("./main.tsx", `./${basename(js.path)}`)
if (css) html = html.replace("</head>", `<link rel="stylesheet" href="./${basename(css.path)}"></head>`)
await writeFile(resolve(output, "index.html"), html)

const server = Bun.serve({
  port: 3093,
  hostname: "localhost",
  fetch(request) {
    const pathname = new URL(request.url).pathname
    const name = pathname === "/" ? "index.html" : pathname.slice(1)
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return new Response("Not found", { status: 404 })
    return new Response(Bun.file(resolve(output, name)), {
      headers: { "Cache-Control": "no-store" },
    })
  },
})
console.log(`MCP panel demo: ${server.url}`)
