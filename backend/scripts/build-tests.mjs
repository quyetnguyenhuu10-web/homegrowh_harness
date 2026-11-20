import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

/** Node 24 test artifact for the canonical TypeScript catalog test.
 * Bundle the same authored modules as the production backend; never run
 * Session/SQLite tests in a different JavaScript runtime.
 */
const repository = fileURLToPath(new URL("../..", import.meta.url))
const require = createRequire(resolve(repository, "host/desktop/package.json"))
const { build } = require("esbuild")
await build({
  entryPoints: [resolve(repository, "backend/tests/catalog.test.ts")],
  outfile: resolve(repository, "backend/dist/catalog.test.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  logLevel: "warning",
  sourcemap: true,
  alias: {
    "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
    "@hh/desktop-protocol": resolve(repository, "package/desktop_protocol/src/protocol.public.ts"),
  },
  nodePaths: [
    resolve(repository, "backend/node_modules"),
    resolve(repository, "host/desktop/node_modules"),
    resolve(repository, "package/chat-workspace/node_modules"),
  ],
})
