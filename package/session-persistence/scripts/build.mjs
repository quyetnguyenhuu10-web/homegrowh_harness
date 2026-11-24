import { mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { createRequire } from "node:module"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const pkg = resolve(root, "package/session-persistence")
// Use the checkout build tool, not a retired backend installation.
const { build } = createRequire(resolve(root, "host/desktop/package.json"))("esbuild")
await mkdir(resolve(pkg, "dist"), { recursive: true })
await build({
  entryPoints: { "dispatcher.public": resolve(pkg, "src/dispatcher.public.ts"), "session_commit_journal": resolve(pkg, "src/session_commit_journal.ts") },
  outdir: resolve(pkg, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  logLevel: "warning",
  alias: { "@hh/error-contract": resolve(root, "package/error_contract/error.mjs") },
})
