import { readFileSync, readdirSync } from "node:fs"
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
  "backend/src",
  "backend/internal/session_persistence/src",
  "package/chat-workspace/src",
  "package/chat-workspace/internal/tool_presentation/src",
  "package/chat-workspace-web/src",
  "package/chat-workspace-mobile/src",
  "plugins/chat-workspace/scripts",
]
const buildFiles = [
  "backend/scripts/build.mjs",
  "package/chat-workspace-web/scripts/build.mjs",
  "package/chat-workspace-mobile/scripts/build.mjs",
  "host/desktop/scripts/build.mjs",
  "scripts/bootstrap-dependencies.mjs",
  "scripts/chat-workspace/install.mjs",
]
const manifests = [
  "backend/package.json",
  "package/chat-workspace/package.json",
  "package/chat-workspace-web/package.json",
  "package/chat-workspace-mobile/package.json",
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
  const backend = path.startsWith("backend/src/")
    || path.startsWith("backend/internal/session_persistence/src/")
  const chat = path.startsWith("package/chat-workspace/src/")
    || path.startsWith("package/chat-workspace/internal/tool_presentation/src/")
    || path.startsWith("plugins/chat-workspace/scripts/")
  if (backend && /@hh\/tool-presentation-dispatcher|createToolPresentationDispatcher/.test(data))
    issues.push(`${path}: Root cannot import Chat's presentation capability`)
  if (chat && /@hh\/root-session-persistence|createSessionPersistenceDispatcher/.test(data))
    issues.push(`${path}: Chat cannot directly import Root's persistence implementation; use HTTP`)
  if (path.startsWith("backend/internal/session_persistence/src/")
    && /@hh\/tool-status|@hh\/tool-presentation-dispatcher/.test(data))
    issues.push(`${path}: Root persistence must not import a tool presentation parser`)
  if (path.startsWith("package/chat-workspace/internal/tool_presentation/src/")
    && /from\s*["']node:(?:fs|sqlite)|from\s*["'][^"']*session_commit_journal/.test(data))
    issues.push(`${path}: Chat presentation must not open SQLite or a Session Journal`)
}
const walk = directory => {
  for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
    if (["dist", "build", "node_modules", ".git"].includes(entry.name)) continue
    const next = join(directory, entry.name)
    if (entry.isDirectory()) walk(next)
    else if ([".ts", ".tsx", ".mjs", ".js", ".cjs"].includes(extname(entry.name))) verify(next)
  }
}
for (const tree of runtimeTrees) walk(tree)
for (const path of buildFiles) verify(path)
for (const path of manifests) {
  const json = JSON.parse(owned(path))
  const dependencies = { ...json.dependencies, ...json.devDependencies }
  if (dependencies["@hh/desktop-event-dispatcher"])
    issues.push(`${path}: must not declare the retired shared package`)
  if (path === "backend/package.json") {
    if (!dependencies["@hh/root-session-persistence"])
      issues.push(`${path}: missing Root-owned persistence dependency`)
    if (dependencies["@hh/tool-presentation-dispatcher"])
      issues.push(`${path}: Root cannot depend on Chat presentation`)
  }
  if (path === "package/chat-workspace/package.json") {
    if (!dependencies["@hh/tool-presentation-dispatcher"])
      issues.push(`${path}: missing Chat-owned presentation dependency`)
    if (dependencies["@hh/root-session-persistence"])
      issues.push(`${path}: Chat must use Root over HTTP, not its implementation`)
  }
}
if (issues.length) {
  console.error("Event Dispatcher dependency boundary failed:\n" + issues.map(x => "  - " + x).join("\n"))
  process.exitCode = 1
} else {
  console.log("Event Dispatcher dependency boundary: Root persistence and Chat presentation are separate")
}
