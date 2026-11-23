import { mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { build } from "esbuild"

const root = fileURLToPath(new URL("../../../..", import.meta.url))
const pkg = resolve(root, "backend/internal/session_persistence")
// This package is owned by Root. Node resolves esbuild from the enclosing
// backend/node_modules; no Desktop/Host checkout or toolchain is required.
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
