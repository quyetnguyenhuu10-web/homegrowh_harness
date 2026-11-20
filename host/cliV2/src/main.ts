import { spawn } from "node:child_process"
import { resolve } from "node:path"

// This outer CLI is a launcher ONLY. The Chat Workspace plugin owns its
// orchestrator, Session/Database capabilities and TUI renderer.
const workspaceCli = resolve(import.meta.dir, "../../../plugins/chat-workspace/cli/runtime")
const executable = resolve(process.env.HH_EXECUTABLE_DIR ?? (process.platform === "win32"
  ? resolve(process.env.LOCALAPPDATA ?? "", "Programs/Homegrowh Harness/bin")
  : resolve(workspaceCli, "../../../../executable")), "job_owner.exe")
const child = spawn(executable, [
  "--", "bun", "--preload", "@opentui/solid/preload", "src/package/host_chat.public.ts",
  ...process.argv.slice(2),
], { cwd: workspaceCli, env: process.env, stdio: "inherit", windowsHide: false })
child.once("error", cause => {
  process.stderr.write(`Cannot start Chat Workspace CLI: ${String(cause)}\n`)
  process.exitCode = 1
})
child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal === null ? 1 : 128)
})
