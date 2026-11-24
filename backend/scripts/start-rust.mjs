// Explicit experimental Rust Root startup; never silently fall back to TS.
import { spawn } from "node:child_process"
import { fstatSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const binary = resolve(repository, "backend/rust/root-backend/target/release",
  process.platform === "win32" ? "hh-root-transport-g4.exe" : "hh-root-transport-g4")
if (!existsSync(binary)) throw Error("Rust Root chưa build: cargo build --release --manifest-path backend/rust/root-backend/Cargo.toml")
const env = { ...process.env }
const args = ["--installation", env.HH_ROOT_INSTALLATION ?? repository,
  "--host", env.HH_ROOT_API_HOST ?? "127.0.0.1",
  "--port", env.HH_ROOT_API_PORT ?? "8080", "--supervised", "true"]
for (const [name, flag] of [
  ["HH_ROOT_DATABASE", "--database-root"], ["HH_ROOT_NATIVE_CONFIG", "--runtime-config"],
  ["HH_ROOT_PROTOCOL_PATH", "--protocol-registry"], ["HH_ROOT_TLS_CERT", "--tls-cert"],
  ["HH_ROOT_TLS_KEY", "--tls-key"], ["HH_ROOT_MAX_REQUEST_RETRIES", "--max-request-retries"]
]) if (env[name] !== undefined) args.push(flag, env[name])
const child = spawn(binary, args, { env, cwd: repository, windowsHide: true, stdio: ["pipe", "inherit", "inherit"] })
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
