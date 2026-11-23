import { mkdir } from "node:fs/promises"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("../../../..", import.meta.url))
const pkg = resolve(root, "backend/internal/session_persistence")
const require = createRequire(resolve(root, "host/desktop/package.json"))
const { build } = require("esbuild")
await mkdir(resolve(pkg, "dist"), { recursive: true })
await build({
  entryPoints: [resolve(pkg, "src/dispatcher.public.ts")],
  outfile: resolve(pkg, "dist/dispatcher.public.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  logLevel: "warning",
  alias: { "@hh/error-contract": resolve(root, "package/error_contract/error.mjs") },
})
