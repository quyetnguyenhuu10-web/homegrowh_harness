import { lstat, realpath, unlink } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { resolve, normalize } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"

const repository = fileURLToPath(new URL("../../", import.meta.url))
export const installOwners = Object.freeze([
  "package/desktop_protocol",
  "package/file-explorer-icons",
  "package/chat-ui-react",
  "package/chat-client",
  "package/chat-presentation-core",
  "package/composer-selection-core",
  "package/conversation-timeline",
  "package/conversation-history-pager",
  "package/native-file-lock",
  "package/file-change-ledger",
  "lib/mcp-workspace",
  "lib/session-runtime-v2",
  "backend/internal/session_persistence",
  "lib/parse-token",
  "lib/tool-status",
  "package/chat-workspace/internal/tool_presentation",
  "package/chat-workspace",
  "package/plugin",
  "plugins/chat-workspace",
  // The standalone native-Job CLI and OpenTUI child each own an independent
  // node_modules graph. In particular the TUI entry imports the canonical
  // @hh/message-hub/channel package, not a repository-relative implementation.
  "plugins/chat-workspace/cli/runtime",
  "plugins/chat-workspace/cli/tui",
])
// Build SDK artifacts before packing them; then build the application-owned
// dispatcher against its installed SDK before downstream composition uses it.
// Consumers never read another package's mutable source/dist via a junction.
export const builtBeforeConsumers = new Set([
  "package/desktop_protocol", "package/file-explorer-icons", "package/chat-ui-react", "package/chat-client", "package/chat-presentation-core", "package/composer-selection-core", "package/conversation-timeline", "package/conversation-history-pager", "package/native-file-lock", "package/file-change-ledger", "lib/mcp-workspace", "lib/session-runtime-v2", "lib/parse-token", "lib/tool-status", "backend/internal/session_persistence", "package/chat-workspace/internal/tool_presentation", "package/plugin",
])
const lockfileOwners = new Set(["lib/session-runtime-v2", "package/chat-workspace/internal/tool_presentation", "package/chat-workspace", "plugins/chat-workspace"])
/** Select before running npm, never recover from a failed ci with install.
 * A dependency migration must refresh stale root lock metadata explicitly. npm
 * ci remains responsible for validating the complete resolved dependency graph. */
export function lockMatchesManifest(manifest, lock) {
  const locked = lock.packages?.[""]
  if (!locked || lock.lockfileVersion !== 3) return false
  return ["name", "version"].every(field => manifest[field] === locked[field])
    && ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta"]
      .every(field => isDeepStrictEqual(manifest[field] ?? {}, locked[field] ?? {}))
}
function installMode(root, owner) {
  const lockPath = resolve(root, owner, "package-lock.json")
  if (!lockfileOwners.has(owner) || !existsSync(lockPath)) return "install"
  const manifest = JSON.parse(readFileSync(resolve(root, owner, "package.json"), "utf8"))
  const lock = JSON.parse(readFileSync(lockPath, "utf8"))
  return lockMatchesManifest(manifest, lock) ? "ci" : "install"
}

/** One-time migration: unlink ONLY the known legacy junction, never its target
 * and never an ordinary node_modules directory or a user-defined junction. */
export async function detachLegacyModules(root, io = { lstat, realpath, unlink }) {
  const modules = resolve(root, "package/chat-workspace/node_modules")
  let entry
  try { entry = await io.lstat(modules) }
  catch (cause) { if (cause.code === "ENOENT") return false; throw cause }
  if (!entry.isSymbolicLink()) return false
  const actual = await io.realpath(modules)
  const expected = resolve(root, "plugins/chat-workspace/node_modules")
  const key = path => process.platform === "win32" ? normalize(path).toLowerCase() : normalize(path)
  if (key(actual) !== key(expected))
    throw Error(`Refusing to unlink unexpected node_modules junction: ${modules} -> ${actual}`)
  await io.unlink(modules)
  return true
}

/** Explicit developer install, not an application bootstrap or runtime repair.
 * Local file: dependencies are packed, not symlinked. Never retry/force peers. */
export async function installChatWorkspace({ root = repository, npmCli = process.env.npm_execpath,
  run = spawnSync, detach = detachLegacyModules } = {}) {
  if (!npmCli) throw Error("Run this installer via npm run chat:install")
  if (await detach(root)) console.log("Removed legacy composition node_modules junction (target retained)")
  for (const owner of installOwners) {
    const mode = installMode(root, owner)
    console.log(`\n=== npm ${mode}: ${owner} ===`)
    const result = run(process.execPath, [npmCli, mode, "--prefix", resolve(root, owner),
      "--install-links=true", "--include=dev", "--no-audit", "--no-fund"], {
      cwd: root, stdio: "inherit", windowsHide: true,
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw Error(`npm install failed for ${owner} (exit ${result.status ?? "unknown"})`)
    if (builtBeforeConsumers.has(owner)) {
      const built = run(process.execPath, [npmCli, "run", "build", "--prefix", resolve(root, owner)], {
        cwd: root, stdio: "inherit", windowsHide: true,
      })
      if (built.error) throw built.error
      if (built.status !== 0) throw Error(`npm build failed for ${owner} (exit ${built.status ?? "unknown"})`)
    }
  }
  console.log("\nChat Workspace local dependencies installed. Next: npm run chat:build")
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.slice(2).some(arg => arg !== "--plan")) throw Error("Usage: npm run chat:install [-- --plan]")
  if (process.argv.includes("--plan")) {
    console.log("Plan only: no writes, npm installs or junction changes.")
    console.log("Detach only package/chat-workspace/node_modules -> plugins/chat-workspace/node_modules, if present.")
    for (const owner of installOwners) {
      console.log(`npm ${installMode(repository, owner)} --prefix ${owner} --install-links=true --include=dev --no-audit --no-fund`)
      if (builtBeforeConsumers.has(owner)) console.log(`npm run build --prefix ${owner}`)
    }
  } else await installChatWorkspace()
}
