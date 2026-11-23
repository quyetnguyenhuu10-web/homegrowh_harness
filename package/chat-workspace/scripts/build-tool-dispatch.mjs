import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { mkdir } from "node:fs/promises"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const require = createRequire(resolve(root, "host/desktop/package.json"))
const { build } = require("esbuild")
const outdir = resolve(root, "package/chat-workspace/dist/backend")
await mkdir(outdir, { recursive: true })
await build({
  entryPoints: [resolve(root, "package/chat-workspace/scripts/tool-dispatch-cli.mjs")],
  outfile: resolve(outdir, "tool_dispatch_cli.mjs"),
  bundle: true, platform: "node", format: "esm", target: "node24",
  sourcemap: true, logLevel: "warning",
  packages: "bundle",
  nodePaths: [
    resolve(root, "package/chat-workspace/node_modules"),
    resolve(root, "host/desktop/node_modules"),
  ],
})
console.log("Independent Chat Workspace Tool Dispatcher:", resolve(outdir, "tool_dispatch_cli.mjs"))
