import { build } from "../../host/desktop/node_modules/esbuild/lib/main.js"
import { resolve } from "node:path"

const root = import.meta.dirname
await build({
  absWorkingDir: root,
  entryPoints: ["src/current.jsx", "src/isolated.jsx", "src/pane.jsx"],
  outdir: resolve(root, "dist"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["chrome130"],
  jsx: "automatic",
  minify: false,
  sourcemap: true,
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
})
