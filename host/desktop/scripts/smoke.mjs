import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"
import { splitConversationStorage } from "../../../scripts/migrations/split_conversations.mjs"
import { startIndependentBackendFixture } from "./independent-backend-fixture.mjs"
const require = createRequire(import.meta.url)
const desktop = fileURLToPath(new URL("..", import.meta.url))
const storage = resolve(desktop, `../../.verify-audit/desktop-smoke-${process.pid}`)
await mkdir(storage, { recursive: true })
// The production runtime accepts only explicitly initialized split indices.
await splitConversationStorage({ legacyRoot: resolve(storage, "no-legacy-source"),
  conversationRoot: resolve(storage, "db"), workspaceRoot: resolve(storage, "db-workspace"), apply: true })
const fixture = await startIndependentBackendFixture({
  root: resolve(desktop, "../.."), repository: resolve(desktop, "../.."),
  databaseRoot: resolve(storage, "db"), workspaceRoot: resolve(storage, "db-workspace"),
})
try {
  const env = { ...process.env }
  delete env.HH_CHAT_HOST_GRANT
  delete env.HH_ROOT_API_TOKEN
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(installedExecutable("job_owner.exe"), ["--", require("electron"), desktop,
    process.argv.includes("--clipboard") ? "--smoke-clipboard" : process.argv.includes("--close-startup") ? "--smoke-close-startup" : "--smoke",
    "--profile", resolve(storage, "profile"),
    "--chat-model-url", fixture.chatModelUrl], { cwd: desktop, env, windowsHide: true, stdio: "inherit" })
  const timer = setTimeout(() => { console.error("Electron smoke timed out"); child.kill() }, 45000)
  try {
    const code = await new Promise((done, fail) => {
      child.once("error", fail)
      child.once("exit", done)
    })
    process.exitCode = code ?? 1
  } finally { clearTimeout(timer) }
} finally { await fixture.close() }
