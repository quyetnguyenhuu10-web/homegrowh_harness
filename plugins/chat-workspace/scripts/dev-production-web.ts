import { cp, readFile, writeFile } from "node:fs/promises"
import { basename, extname, relative, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const production = resolve(root, "dist/desktop")
const destination = resolve(root, "dist/production-web")

// Build the unmodified production UI exactly as Electron consumes it.
await import("./build-desktop.ts")
await cp(production, destination, { recursive: true, force: true })
await cp(resolve(root, "../../host/desktop/src/desktop_shell.css"), resolve(destination, "host-layout.css"))
await cp(resolve(root, "src/production_web/mcp-samples.json"), resolve(destination, "mcp-samples.json"))

const bridge = await Bun.build({
  entrypoints: [resolve(root, "src/production_web/bridge.ts")],
  outdir: destination,
  target: "browser",
  format: "iife",
  naming: { entry: "preview-bridge.[ext]" },
})
const controls = await Bun.build({
  entrypoints: [resolve(root, "src/production_web/controls.tsx")],
  outdir: destination,
  target: "browser",
  splitting: false,
  format: "esm",
  naming: { entry: "preview-controls.[ext]" },
})
for (const build of [bridge, controls]) if (!build.success) {
  for (const log of build.logs) console.error(log)
  process.exit(1)
}
const bridgeScript = bridge.outputs.find(file => file.kind === "entry-point" && file.path.endsWith(".js"))
const controlScript = controls.outputs.find(file => file.kind === "entry-point" && file.path.endsWith(".js"))
if (!bridgeScript || !controlScript) throw new Error("Preview bundle missing")
const styles = controls.outputs.filter(file => file.path.endsWith(".css"))
let html = await readFile(resolve(production, "index.html"), "utf8")
// The real Electron entry forbids network; only this isolated browser demo loads local sample data.
html = html.replace("connect-src 'none'", "connect-src 'self'")
  .replace("</head>", `<link rel="stylesheet" href="./host-layout.css"/><link rel="stylesheet" href="./embedded.css"/><script src="./${basename(bridgeScript.path)}"></script>`
  + styles.map(file => `<link rel="stylesheet" href="./${relative(destination, file.path).replaceAll("\\", "/")}"/>`).join("") + "</head>")
  .replace("</body>", `<script type="module" src="./${basename(controlScript.path)}"></script></body>`)
await writeFile(resolve(destination, "index.html"), html)

if (process.argv.includes("--build-only")) {
  console.log("Homegrowth production web preview built:", destination)
  process.exit(0)
}

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2", ".webp": "image/webp",
}
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 3094,
  async fetch(request) {
    const path = new URL(request.url).pathname.slice(1) || "index.html"
    const segments = path.split("/")
    if (segments.some(segment => !segment || segment === "." || segment === ".." || !/^[\w.-]+$/.test(segment)))
      return new Response("Not found", { status: 404 })
    const file = Bun.file(resolve(destination, ...segments))
    if (!await file.exists()) return new Response("Not found", { status: 404 })
    return new Response(file, { headers: { "Cache-Control": "no-store",
      "Content-Type": mime[extname(path)] ?? "application/octet-stream" } })
  },
})
console.log(`Homegrowth production web preview: ${server.url}`)
