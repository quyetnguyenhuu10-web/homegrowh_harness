import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

/** Legacy Host/Desktop output path only. The canonical source and builder live
 * in root backend/; no duplicate Session, DB, SSE or worker implementation is
 * kept in this plugin. Host Desktop continues launching its old executable. */
const repository = fileURLToPath(new URL("../../..", import.meta.url))
await import("../../../backend/scripts/build.mjs")
const source = resolve(repository, "backend/dist")
const target = resolve(repository, "plugins/chat-workspace/dist/backend")
await mkdir(target, { recursive: true })
for (const name of [
  "runtime.mjs", "runtime.mjs.map",
  "database_service.worker.mjs", "database_service.worker.mjs.map",
  "session_row_ram.worker.js", "session_row_ram.worker.js.map",
  "terminal_delta.worker.js",
]) await copyFile(resolve(source, name), resolve(target, name))
// Preserve the original executable's package-relative normalization path.
await writeFile(resolve(target, "main.mjs"), [
  'import { runChatWorkspace } from "./runtime.mjs"',
  'import { normalize_error } from "../../../../package/error_contract/error.mjs"',
  "",
  "if (!process.versions.electron || process.versions.bun)",
  '  throw Error("Chat Workspace requires the Electron Node runtime")',
  "try {",
  "  await runChatWorkspace()",
  "} catch (cause) {",
  '  const issue = normalize_error(cause, { source: "chat_workspace", operation: "bootstrap" })',
  '  process.stderr.write(JSON.stringify(issue) + "\\n")',
  "  process.exitCode = 1",
  "}",
  "",
].join("\n"))
console.log("Desktop compatibility backend:", target)
