import { cp, readFile, writeFile } from "node:fs/promises"
import { build, transform } from "esbuild"
import { basename, relative, resolve } from "node:path"
import { browserReactPeers } from "./react-peers.shared_leaf.ts"
import { servePreview } from "./preview-server.shared_leaf.ts"
import { buildDesktopRenderer } from "./desktop_renderer.shared_leaf.ts"

const root = resolve(import.meta.dirname, "..")
const production = resolve(root, "dist/desktop")
const destination = resolve(root, "dist/production-web")

// Preview the exact same staged renderer and atomic publication consumed by Electron.
await buildDesktopRenderer({ build, transform, browserReactPeers })
await cp(production, destination, { recursive: true, force: true })
await cp(resolve(root, "../../host/desktop/src/desktop_shell.css"),
  resolve(destination, "host-layout.css"))
await cp(resolve(root, "src/production_web/mcp-samples.json"),
  resolve(destination, "mcp-samples.json"))
const loader = { ".svg": "file", ".png": "file", ".woff": "file",
  ".woff2": "file", ".ttf": "file" }
await build({
  entryPoints: [resolve(root, "src/production_web/bridge.ts")],
  outfile: resolve(destination, "preview-bridge.js"), bundle: true,
  platform: "browser", format: "iife", target: "chrome130", loader,
})
const controls = await build({
  entryPoints: [resolve(root, "src/production_web/controls.tsx")],
  outdir: destination, bundle: true, platform: "browser", target: "chrome130",
  format: "esm", splitting: false, entryNames: "preview-controls",
  assetNames: "assets/[name]-[hash]", loader,
  plugins: [browserReactPeers], metafile: true,
})
const styles = Object.keys(controls.metafile.outputs)
  .filter(path => path.endsWith(".css"))
let html = await readFile(resolve(production, "index.html"), "utf8")
html = html.replace("connect-src 'none'", "connect-src 'self'")
  .replace("</head>", `<link rel="stylesheet" href="./host-layout.css"/><link rel="stylesheet" href="./embedded.css"/><script src="./preview-bridge.js"></script>`
    + styles.map(path => `<link rel="stylesheet" href="./${relative(destination, path).replaceAll("\\", "/")}"/>`).join("")
    + "</head>")
  .replace("</body>", '<script type="module" src="./preview-controls.js"></script></body>')
await writeFile(resolve(destination, "index.html"), html)
if (process.argv.includes("--build-only")) {
  console.log("Homegrowth production web preview built:", destination)
} else {
  console.log("Homegrowth production web preview:", await servePreview(destination, 3094))
}
