import { copyFile, mkdir, rm } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { build } from "esbuild"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const source = resolve(repository, "backend/src")
const out = resolve(repository, "backend/dist")

// The error-contract builder updates a compatibility declaration in place.
// Running it unconditionally from simultaneous backend builds can hit a
// Windows copyFile sharing violation. Rebuild only when its authored inputs
// changed, not when another caller is using the already-current artifact.
const errorRoot = resolve(repository, "package/error_contract")
function authoredFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = resolve(directory, entry.name)
    return entry.isDirectory() ? authoredFiles(file)
      : entry.isFile() && entry.name.endsWith(".ts") ? [file] : []
  })
}
const errorOutputs = [
  resolve(errorRoot, "dist/error.public.js"),
  resolve(errorRoot, "dist/error.public.d.ts"),
  resolve(errorRoot, "error.d.mts"),
]
const errorInputs = [
  resolve(errorRoot, "tsconfig.json"),
  resolve(errorRoot, "scripts/build.mjs"),
  ...authoredFiles(resolve(errorRoot, "src")),
]
const needErrorBuild = !existsSync(resolve(errorRoot, "error.mjs"))
  || errorOutputs.some(file => !existsSync(file))
  || Math.min(...errorOutputs.map(file => statSync(file).mtimeMs))
    < Math.max(...errorInputs.map(file => statSync(file).mtimeMs))
if (needErrorBuild)
  execFileSync(process.execPath, [resolve(errorRoot, "scripts/build.mjs")], {
    stdio: "inherit",
  })
await mkdir(out, { recursive: true })
// Remove artifacts from the old Workspace-composed backend. These entries
// are not part of Root's process graph and must not survive an incremental
// build from a checkout that previously had Chat installed.
for (const obsolete of ["runtime.mjs", "database_service.worker.mjs",
  "session_row_ram.worker.js", "catalog.test.mjs"]) {
  await rm(resolve(out, obsolete), { force: true })
  await rm(resolve(out, obsolete + ".map"), { force: true })
}
const rootPersistence = resolve(repository, "backend/internal/session_persistence")
await mkdir(resolve(rootPersistence, "dist"), { recursive: true })
const options = {
  bundle: true, platform: "node", format: "esm", target: "node24",
  sourcemap: true, logLevel: "warning",
  alias: {
    "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
    "@hh/conversation-store": resolve(repository, "lib/conversation-store/src/index.ts"),
    "@hh/desktop-session": resolve(repository, "backend/internal/session/src/session.public.ts"),
    "@hh/root-session-persistence": resolve(repository, "backend/internal/session_persistence/src/dispatcher.public.ts"),
    "@hh/session-runtime-v2": resolve(repository, "lib/session-runtime-v2/src/index.ts"),
  },
  nodePaths: [
    resolve(repository, "backend/node_modules"),
  ],
}
await build({
  ...options,
  entryPoints: {
    root: resolve(source, "root_backend.public.ts"),
  },
  outdir: out,
  outExtension: { ".js": ".mjs" },
})
await build({
  ...options,
  entryPoints: [resolve(rootPersistence, "src/dispatcher.public.ts")],
  outfile: resolve(rootPersistence, "dist/dispatcher.public.mjs"),
})
await build({
  ...options, entryPoints: [resolve(source, "backend/session_commit_journal.ts")],
  outfile: resolve(out, "session_commit_journal.mjs"),
})
await build({
  ...options, entryPoints: [resolve(source, "backend/session_journal_codec.shared_leaf.ts")],
  outfile: resolve(out, "session_journal_codec.mjs"),
})
// This worker belongs to Root's Session API. Bundle its authored source here,
// so a standalone Root build never relies on a Chat-owned dist artifact.
await build({
  ...options,
  entryPoints: [resolve(repository, "backend/internal/session/src/terminal_delta.worker.ts")],
  outfile: resolve(out, "terminal_delta.worker.js"),
})
await copyFile(resolve(repository, "backend/scripts/start.mjs"), resolve(out, "main.mjs"))
console.log("Standalone Node 24 Root backend:", out)
