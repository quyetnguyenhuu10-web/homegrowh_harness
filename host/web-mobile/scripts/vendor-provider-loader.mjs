import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

/** Explicit Web Host composition for exactly two existing Node providers.
 * This code executes only on the trusted server, not in an SDK or browser;
 * credentials and model registration remain server-side. */
export async function loadBundledVendor(id) {
  if (id !== "codex-gateway" && id !== "antigravity")
    throw new Error("Web Host has no such built-in vendor")
  const relative = id === "codex-gateway"
    ? "plugins/codex_gateway/dist/backend/plugin.public.mjs"
    : "plugins/antigravity/dist/index.js"
  const root = process.env.HH_WEB_ROOT
  if (!root) throw new Error("Web Host root is not initialized")
  const imported = await import(pathToFileURL(resolve(root, relative)).href)
  if (!imported || !imported.plugin || typeof imported.plugin.invoke !== "function")
    throw new Error(`Built-in vendor ${id} has no valid Node entrypoint`)
  return imported.plugin
}
