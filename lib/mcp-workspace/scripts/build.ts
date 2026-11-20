import { resolve } from "node:path"
import { build } from "esbuild"
const root = resolve(import.meta.dirname, "..")
await build({ entryPoints: [resolve(root, "index.ts")],
  outdir: resolve(root, "dist"), target: "node24", platform: "node",
  bundle: true, format: "esm",
  external: ["@hh/error-contract", "ajv", "ajv/*", "smol-toml"],
})
