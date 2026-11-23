import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("..", import.meta.url))
const repository = resolve(root, "../..")
const source = resolve(root, "src")
const out = resolve(root, "dist")
const require = createRequire(resolve(repository, "host/desktop/package.json"))
const { build } = require("esbuild")

// Consume the already-built shared error contract. Web Host builds must not
// mutate original Chat Workspace packages or shared production artifacts.
if (!existsSync(resolve(repository, "package/error_contract/error.mjs")))
  throw Error("Missing shared error contract; build the dependency separately")
await mkdir(out, { recursive: true })
const options = {
  platform: "node", format: "esm", target: "node24", bundle: true,
  sourcemap: true, logLevel: "warning",
  alias: {
    "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
    "@hh/desktop-protocol": resolve(repository, "package/desktop_protocol/src/protocol.public.ts"),
    "@hh/conversation-store": resolve(repository, "lib/conversation-store/src/index.ts"),
    "@hh/conversation-history-pager": resolve(repository, "package/conversation-history-pager/src/index.ts"),
    "@hh/conversation-timeline/timeline": resolve(repository, "package/conversation-timeline/src/timeline.public.ts"),
    "@hh/root-session-persistence": resolve(repository, "backend/internal/session_persistence/src/dispatcher.public.ts"),
    "@hh/tool-presentation-dispatcher": resolve(repository, "package/chat-workspace/internal/tool_presentation/src/dispatcher.public.ts"),
  },
  nodePaths: [
    resolve(repository, "package/chat-workspace/node_modules"),
    resolve(repository, "host/desktop/node_modules"),
    resolve(repository, "lib/mcp-workspace/node_modules"),
    resolve(repository, "lib/session-runtime-v2/node_modules"),
  ],
}

await build({ ...options,
  stdin: {
    sourcefile: "web-host-entry.ts", resolveDir: source,
    contents: `export { runChatWorkspace } from "./runtime.public.ts";
export { createDesktopHost } from "./backend/host.public.ts";`,
  },
  outfile: resolve(out, "main.mjs"),
})
await build({ ...options, entryPoints: [resolve(source, "database_service.worker.public.ts")],
  outfile: resolve(out, "database_service.worker.mjs") })
await build({ ...options, entryPoints: [resolve(source, "backend/session_row_ram.worker.public.ts")],
  outfile: resolve(out, "session_row_ram.worker.js") })
await copyFile(resolve(repository, "package/chat-workspace/internal/session/dist/terminal_delta.worker.js"),
  resolve(out, "terminal_delta.worker.js"))
console.log("Web Host backend (Node-only):", out)
