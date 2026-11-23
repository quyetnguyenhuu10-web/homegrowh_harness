import { copyFile, mkdir, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { createRequire } from "node:module"

/** Independent Workspace service packager. Root Backend has its own canonical
 * backend/dist artifacts and the Workspace plugin must never ship copies. */
const repository = fileURLToPath(new URL("../../..", import.meta.url))
const target = resolve(repository, "plugins/chat-workspace/dist/backend")
await mkdir(target, { recursive: true })
// Clean only the known retired compatibility copies. Never sweep the folder:
// independent workspace binaries and renderer assets have separate owners.
for (const name of [
  "runtime.mjs", "runtime.mjs.map", "main.mjs",
  "database_service.worker.mjs", "database_service.worker.mjs.map",
  "session_row_ram.worker.js", "session_row_ram.worker.js.map",
  "terminal_delta.worker.js", "fonts.mjs", "fonts.mjs.map",
  "tool_dispatch_owner.mjs", "tool_dispatch_owner.mjs.map",
  "tool_dispatch_cli.mjs", "tool_dispatch_cli.mjs.map",
]) await rm(resolve(target, name), { force: true })
const require = createRequire(resolve(repository, "host/desktop/package.json"))
const { build } = require("esbuild")
// The Chat launcher runs this artifact as its own Node service.
// Repository, permissions, model policy, font storage and native executor
// ownership are bundled into this Workspace child.
await build({
  entryPoints: [resolve(repository, "plugins/chat-workspace/scripts/workspace-backend-cli.mjs")],
  outfile: resolve(target, "workspace_service.mjs"),
  bundle: true, platform: "node", format: "esm", target: "node24",
  sourcemap: true, logLevel: "warning",
  alias: {
    "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
    "@hh/desktop-protocol": resolve(repository, "package/desktop_protocol/src/protocol.public.ts"),
    "@hh/chat-client/intervention": resolve(repository, "package/chat-client/src/intervention.public.ts"),
    // The local Chat spool routing is newer than the installed packed SDK.
    // Use the original compiled SDK directly; do not fork its event DSL.
    "@hh/desktop-event-dispatcher": resolve(repository,
      "package/chat-workspace/internal/event_dispatcher/dist/dispatcher.public.js"),
  },
  nodePaths: [
    resolve(repository, "host/desktop/node_modules"),
    resolve(repository, "backend/node_modules"),
    resolve(repository, "package/chat-workspace/node_modules"),
  ],
})
// createTerminalDeltaInbox uses a real Worker URL resolved next to this
// independently bundled Chat service, not next to Root's runtime.
await copyFile(resolve(repository, "package/chat-workspace/internal/session/dist/terminal_delta.worker.js"),
  resolve(target, "terminal_delta.worker.js"))
console.log("Independent Chat Workspace service:", target)
