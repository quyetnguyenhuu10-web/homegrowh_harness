// Explicit experimental Rust Root startup; never silently fall back to TS.
import { spawn } from "node:child_process"
import { fstatSync, existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { backendExecutablePaths, backendLaunchConfig } from "../../scripts/backend-launch-config.mjs"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const env = { ...process.env }
const { rootEntry: binary } = backendExecutablePaths(repository, env)
const { rootInstallation, rootCwd, rootRuntime, rootRegistry } = backendLaunchConfig(repository, env)
if (!existsSync(binary)) throw Error("Rust Root chưa build: cargo build --release --manifest-path root/Cargo.toml")
const args = ["--installation", rootInstallation,
  "--runtime-config", rootRuntime, "--protocol-registry", rootRegistry,
  "--host", env.HH_ROOT_API_HOST ?? "127.0.0.1",
  "--port", env.HH_ROOT_API_PORT ?? "8080", "--supervised", "true"]
for (const [name, flag] of [
  ["HH_ROOT_DATABASE", "--database-root"], ["HH_ROOT_TLS_CERT", "--tls-cert"],
  ["HH_ROOT_TLS_KEY", "--tls-key"], ["HH_ROOT_MAX_REQUEST_RETRIES", "--max-request-retries"]
]) if (env[name] !== undefined) args.push(flag, env[name])
const child = spawn(binary, args, { env, cwd: rootCwd, windowsHide: true, stdio: ["pipe", "inherit", "inherit"] })
delete process.env.HH_ROOT_API_TOKEN
let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  child.stdin.end()
}
child.stdin.on("error", () => {})
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
let parentPipe = false
try {
  const input = fstatSync(0)
  parentPipe = input.isFIFO() || !(input.isCharacterDevice() || input.isFile() || input.isSocket())
} catch {}
if (parentPipe) { process.stdin.once("end", stop); process.stdin.resume() }
child.once("error", cause => { console.error(cause); process.exitCode = 1; process.stdin.pause() })
child.once("exit", (code, signal) => {
  process.stdin.pause()
  process.removeListener("SIGINT", stop)
  process.removeListener("SIGTERM", stop)
  process.exitCode = code ?? (signal ? 1 : 0)
})
