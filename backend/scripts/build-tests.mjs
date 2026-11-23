import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { build } from "esbuild"

/** Node 24 Root-owned test artifact for the real Conversation Store.
 * Build against the authoritative Store source rather than depending on
 * an independently installed or prebuilt library dist in a clean checkout.
 */
const repository = fileURLToPath(new URL("../..", import.meta.url))
await build({
  entryPoints: [resolve(repository, "lib/conversation-store/src/index.ts")],
  outfile: resolve(repository, "backend/dist/conversation_store.test.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  logLevel: "warning",
  sourcemap: true,
})
