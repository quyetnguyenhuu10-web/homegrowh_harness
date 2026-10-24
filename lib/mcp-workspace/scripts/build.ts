import { resolve } from "node:path"
const root = resolve(import.meta.dir, "..")
const built = await Bun.build({ entrypoints: [resolve(root, "src/index.ts")],
  outdir: resolve(root, "dist"), target: "node", format: "esm",
  external: ["@hh/error-contract", "ajv", "ajv/*", "smol-toml"],
})
if (!built.success) throw new AggregateError(built.logs, "MCP plugin build failed")
