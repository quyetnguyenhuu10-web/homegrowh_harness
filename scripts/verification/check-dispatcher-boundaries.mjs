import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** The Root persistence capability and Chat presentation capability are
 * separate dependencies. A source import, alias, or manifest reintroducing
 * the former @hh/desktop-event-dispatcher is a build-time architecture error.
 *
 * This guard deliberately checks authored runtime entrypoints, not historical
 * documents/tests; one retired test fixture must never authorize production
 * use of the mixed dependency.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const runtimeTrees = [
  "package/session-persistence/src",
  "workspace-frontend/src",
  "host/runtime/src",
  "session-backend/src",
  "workspace-backend/src",
  "plugins/chat-workspace/scripts",
]
const buildFiles = [
  "package/session-persistence/scripts/build.mjs",
  "scripts/start-all.mjs",
  "host/desktop/scripts/build.mjs",
  "scripts/bootstrap-dependencies.mjs",
  "scripts/chat-workspace/install.mjs",
]
const manifests = [
  "package/session-persistence/package.json",
  "workspace-frontend/package.json",
  "host/desktop/package.json",
]
const forbidden = [
  /@hh\/desktop-event-dispatcher/,
  /(?:chat-workspace[/\\]internal[/\\]event_dispatcher|internal[/\\]event_dispatcher[/\\](?:src|dist))/,
]
const issues = []
const owned = (path) => readFileSync(resolve(root, path), "utf8")
const verify = path => {
  const data = owned(path)
  for (const expression of forbidden)
    if (expression.test(data))
      issues.push(`${path}: retired shared event dispatcher dependency is forbidden (${expression})`)
  if (/chat-workspace-(?:web|mobile)/.test(data))
    issues.push(`${path}: retired Web/Mobile Workspace backend fork is forbidden`)
  const backend = path.startsWith("package/session-persistence/src/")
  const chat = path.startsWith("workspace-frontend/src/")
    || path.startsWith("plugins/chat-workspace/scripts/")
  if (backend && /@hh\/tool-presentation-dispatcher|createToolPresentationDispatcher/.test(data))
    issues.push(`${path}: Root cannot import Chat's presentation capability`)
  if (chat && /@hh\/root-session-persistence|createSessionPersistenceDispatcher/.test(data))
    issues.push(`${path}: Chat cannot directly import Root's persistence implementation; use HTTP`)
  if (backend
    && /@hh\/tool-status|@hh\/tool-presentation-dispatcher/.test(data))
    issues.push(`${path}: Root persistence must not import a tool presentation parser`)
  if (path.startsWith("workspace-frontend/src/")
    && /from\s*["']node:(?:fs|sqlite)|from\s*["'][^"']*session_commit_journal/.test(data))
    issues.push(`${path}: Chat presentation must not open SQLite or a Session Journal`)
}
const walk = directory => {
  for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
    if (["dist", "build", "node_modules", ".git"].includes(entry.name)) continue
    const next = join(directory, entry.name).replaceAll("\\", "/")
    if (entry.isDirectory()) walk(next)
    else if ([".ts", ".tsx", ".mjs", ".js", ".cjs", ".rs"].includes(extname(entry.name))) verify(next)
  }
}
for (const tree of runtimeTrees) walk(tree)
for (const path of buildFiles) verify(path)
for (const path of manifests) {
  verify(path)
  const json = JSON.parse(owned(path))
  const dependencies = { ...json.dependencies, ...json.devDependencies }
  if (dependencies["@hh/desktop-event-dispatcher"])
    issues.push(`${path}: must not declare the retired shared package`)
  if (path === "package/session-persistence/package.json") {
    if (json.name !== "@hh/root-session-persistence")
      issues.push(`${path}: must retain the persistence SDK identity`)
    if (dependencies["@hh/tool-presentation-dispatcher"])
      issues.push(`${path}: Root cannot depend on Chat presentation`)
  }
  if (path === "workspace-frontend/package.json") {
    if (dependencies["@hh/tool-presentation-dispatcher"] || dependencies["@hh/desktop-session"])
      issues.push(`${path}: retired TypeScript backend dependency`)
    if (dependencies["@hh/root-session-persistence"])
      issues.push(`${path}: Chat must use Root over HTTP, not its implementation`)
  }
}
if (existsSync(resolve(root, "package/chat-workspace/package.json"))
  || existsSync(resolve(root, "package/chat-workspace/src/backend")))
  issues.push("package/chat-workspace: retired TypeScript Workspace owner must not exist")
// The active Rust executables are independent Cargo owners. In particular,
// neither can link the other as a library, and the renderer hosts cannot own a fork.
for (const variant of ["web", "mobile"])
  if (existsSync(resolve(root, `package/chat-workspace-${variant}/package.json`)))
    issues.push(`package/chat-workspace-${variant}: retired backend package must not exist`)
for (const [owner, other] of [["session-backend", "workspace-backend"], ["workspace-backend", "session-backend"]]) {
  const manifest = owned(`${owner}/Cargo.toml`)
  if (manifest.includes(other) || /hh-(?:chat|root)-backend\s*=/.test(manifest))
    issues.push(`${owner}/Cargo.toml: must not link the other backend implementation`)
}
if (issues.length) {
  console.error("Event Dispatcher dependency boundary failed:\n" + issues.map(x => "  - " + x).join("\n"))
  process.exitCode = 1
} else {
  console.log("Event Dispatcher dependency boundary: Root persistence and Chat presentation are separate")
}
