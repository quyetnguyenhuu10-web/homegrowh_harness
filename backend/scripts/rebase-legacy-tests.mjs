import { readdir, readFile, writeFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { fileURLToPath } from "node:url"

/** One-time source-path migration for tests that intentionally inspect/import
 * the canonical implementation rather than a compatibility facade.
 * Idempotent: running again cannot rewrite the already relocated prefixes.
 *
 * Do not rewrite UI implementation or business logic; this is ONLY for tests.
 */
const repository = fileURLToPath(new URL("../..", import.meta.url))
const locations = [
  resolve(repository, "package/chat-workspace/tests"),
  resolve(repository, "package/chat-workspace/integration-tests"),
  resolve(repository, "plugins/chat-workspace/test"),
]
const oldToNew = [
  ["../../../package/chat-workspace/src/backend/", "../../../backend/src/backend/"],
  ["../../../package/chat-workspace/src/runtime.public.", "../../../backend/src/runtime.public."],
  ["../../../package/chat-workspace/src/server.public.", "../../../backend/src/server.public."],
  ["../src/backend/", "../../../backend/src/backend/"],
  ["../src/runtime.public.", "../../../backend/src/runtime.public."],
  ["../src/server.public.", "../../../backend/src/server.public."],
  ["package/chat-workspace/src/backend/", "backend/src/backend/"],
  ["package/chat-workspace/src/runtime.public.", "backend/src/runtime.public."],
  ["package/chat-workspace/src/server.public.", "backend/src/server.public."],
  ["package/chat-workspace/src/server.shared_leaf.", "backend/src/server.shared_leaf."],
  ["package/chat-workspace/src/native_mcp_peer.contract.", "backend/src/native_mcp_peer.contract."],
  ["package/chat-workspace/src/database_service.worker.", "backend/src/database_service.worker."],
]
async function filesUnder(directory) {
  const results = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = join(directory, entry.name)
    if (entry.isDirectory()) results.push(...await filesUnder(child))
    else if (entry.isFile() && /\.(?:ts|tsx|mjs|cjs)$/.test(entry.name)) results.push(child)
  }
  return results
}
let changed = 0
for (const location of locations) {
  for (const path of await filesUnder(location)) {
    const original = await readFile(path, "utf8")
    let updated = original
    for (const [oldName, newName] of oldToNew)
      updated = updated.replaceAll(oldName, newName)
    if (updated !== original) {
      await writeFile(path, updated)
      changed++
    }
  }
}
console.log("Legacy Chat Workspace test source paths rebased:", changed)
