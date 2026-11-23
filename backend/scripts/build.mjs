import { copyFile, mkdir } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { existsSync, readdirSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const source = resolve(repository, "backend/src")
const out = resolve(repository, "backend/dist")
const require = createRequire(resolve(repository, "host/desktop/package.json"))
const { build } = require("esbuild")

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
const rootPersistence = resolve(repository, "backend/internal/session_persistence")
await mkdir(resolve(rootPersistence, "dist"), { recursive: true })
const options = {
  bundle: true, platform: "node", format: "esm", target: "node24",
  sourcemap: true, logLevel: "warning",
  alias: {
    "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
    "@hh/desktop-protocol": resolve(repository, "package/desktop_protocol/src/protocol.public.ts"),
    "@hh/conversation-store": resolve(repository, "lib/conversation-store/src/index.ts"),
    "@hh/conversation-history-pager": resolve(repository, "package/conversation-history-pager/src/index.ts"),
    "@hh/root-session-persistence": resolve(repository, "backend/internal/session_persistence/src/dispatcher.public.ts"),
    "@hh/conversation-timeline/timeline": resolve(repository, "package/conversation-timeline/src/timeline.public.ts"),
  },
  nodePaths: [
    resolve(repository, "host/desktop/node_modules"),
    resolve(repository, "backend/node_modules"),
    resolve(repository, "package/chat-workspace/node_modules"),
    resolve(repository, "lib/session-runtime-v2/node_modules"),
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
  ...options, entryPoints: [resolve(source, "runtime.public.ts")],
  outfile: resolve(out, "runtime.mjs"),
})
await build({
  ...options, entryPoints: [resolve(source, "backend/session_commit_journal.ts")],
  outfile: resolve(out, "session_commit_journal.mjs"),
})
await build({
  ...options, entryPoints: [resolve(source, "backend/session_journal_codec.shared_leaf.ts")],
  outfile: resolve(out, "session_journal_codec.mjs"),
})
await build({
  ...options, entryPoints: [resolve(source, "database_service.worker.public.ts")],
  outfile: resolve(out, "database_service.worker.mjs"),
})
await build({
  ...options, entryPoints: [resolve(source, "backend/session_row_ram.worker.public.ts")],
  outfile: resolve(out, "session_row_ram.worker.js"),
})
await copyFile(
  resolve(repository, "package/chat-workspace/internal/session/dist/terminal_delta.worker.js"),
  resolve(out, "terminal_delta.worker.js"),
)
await copyFile(resolve(repository, "backend/scripts/start.mjs"), resolve(out, "main.mjs"))
console.log("Canonical Node 24 Chat Workspace backend:", out)
