/** Clone-safe one-command setup + launcher.
 *
 * From a clean Windows checkout: `npm run app` installs/builds EVERYTHING,
 * including the checkout's own Native executable, then launches the same
 * supervised Root -> Chat -> Electron runtime as `npm run start:all`.
 * A successful setup is stamped locally; later starts are fast and never
 * repair/rebuild a running Native binary in another installation.
 */
import { createHash } from "node:crypto"
import { spawn, execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { npmCli } from "./bootstrap-dependencies.mjs"

export const repository = resolve(fileURLToPath(new URL("..", import.meta.url)))
export const requiredArtifacts = Object.freeze([
  "executable/homegrowth_harness.exe", "executable/job_owner_host.exe",
  "executable/node/node.exe", "executable/tool_runtime_tools/src/_runtime/tool_host_operation.public.js",
  ".local/runtimev2.toml", ".local/runtime-root.toml", ".local/runtime-chat.toml",
  ".local/settings.toml", ".local/providers.toml",
  "session-backend/build/release/hh-root-transport-g4.exe",
  "workspace-backend/build/release/hh-chat-backend.exe",
  "plugins/chat-workspace/dist/desktop/index.html", "host/desktop/dist/main.cjs",
  "host/runtime/target/release/hh-host-runtime.exe", "host/runtime/runtime/execution_worker.mjs",
  "host/desktop/node_modules/electron/dist/electron.exe",
  "plugins/native-mcp/dist/plugin.mjs", "plugins/terminal/dist/plugin.mjs",
])

const sha = content => createHash("sha256").update(content).digest("hex")

export function instanceEnvironment(root, base = process.env) {
  root = resolve(root)
  const bin = join(root, "executable")
  const runtime = join(root, ".local", "runtimev2.toml")
  const instance = sha(process.platform === "win32" ? root.toLowerCase() : root).slice(0, 16)
  const userData = resolve(base.LOCALAPPDATA || join(root, ".local"),
    "Homegrowh Harness", "instances", instance)
  return {
    ...base,
    // Never reuse the Native multi-call image from another clone/installation.
    HH_EXECUTABLE_DIR: bin,
    HH_ROOT_NATIVE_CONFIG: base.HH_ROOT_NATIVE_CONFIG ?? join(root, ".local", "runtime-root.toml"),
    HH_CHAT_RUNTIME_PATH: base.HH_CHAT_RUNTIME_PATH ?? join(root, ".local", "runtime-chat.toml"),
    HH_CHAT_NATIVE_EXECUTABLE: join(bin, "homegrowth_harness.exe"),
    HH_RUNTIME_CONFIG_PATH: runtime,
    HH_ROOT_INSTALLATION: join(root, "session-backend"),
    HH_CHAT_APP_ROOT: join(root, "workspace-backend", "standalone"),
    HH_CHAT_RENDERER_ASSETS: base.HH_CHAT_RENDERER_ASSETS ?? join(root, "plugins/chat-workspace/dist/desktop"),
    // Checkout development uses explicitly built binaries and deployment
    // runtime configs. Neither backend searches the repository for source.
    HH_ROOT_EXECUTABLE: base.HH_ROOT_EXECUTABLE ?? join(root, "session-backend/build/release/hh-root-transport-g4.exe"),
    HH_CHAT_EXECUTABLE: base.HH_CHAT_EXECUTABLE ?? join(root, "workspace-backend/build/release/hh-chat-backend.exe"),
    HH_HOST_RUNTIME_EXECUTABLE: base.HH_HOST_RUNTIME_EXECUTABLE ?? join(root, "host/runtime/target/release/hh-host-runtime.exe"),
    // Root and Chat retain independent ownership; data live outside the
    // checkout and cannot collide with another clone or disappear on re-clone.
    HH_ROOT_DATABASE: base.HH_ROOT_DATABASE ?? join(userData, "conversations"),
    HH_CHAT_WORKSPACE_ROOT: base.HH_CHAT_WORKSPACE_ROOT ?? join(userData, "workspace"),
    HH_CHAT_INITIAL_REPOSITORY: base.HH_CHAT_INITIAL_REPOSITORY ?? root,
    HH_DESKTOP_PROFILE: base.HH_DESKTOP_PROFILE ?? join(userData, "desktop-profile"),
  }
}

export async function artifactHealth(root = repository) {
  const missing = []
  for (const relative of requiredArtifacts) {
    const path = join(root, relative)
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size <= 0) missing.push(relative)
    } catch { missing.push(relative) }
  }
  return missing
}

export function checkoutFingerprint(root = repository) {
  // A cached build is valid only for this exact checkout and modified source.
  // Ignore node_modules/dist/.local/build via Git's declared ignore rules.
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
  const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"],
    { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).trim()
  const dirtyPaths = status.split("\n").filter(Boolean).map(line => line.slice(3))
  const hash = createHash("sha256").update("app-bootstrap-v1\0").update(revision)
  for (const file of dirtyPaths.sort()) {
    hash.update("\0" + file)
    const fullPath = resolve(root, file)
    // Deleted files are part of the key; don't open names escaping the tree.
    if (fullPath.startsWith(root + "\\") || fullPath.startsWith(root + "/")) {
      if (existsSync(fullPath)) {
        try {
          const info = readFileSync(fullPath)
          hash.update(info)
        } catch { hash.update("\0unreadable") }
      }
    }
  }
  return hash.digest("hex")
}

export async function needsSetup({ root = repository, fingerprint } = {}) {
  const marker = join(root, ".local", "app-setup.json")
  let previous
  try { previous = JSON.parse(await readFile(marker, "utf8")) }
  catch { return true }
  return previous.version !== 1 || previous.fingerprint !== fingerprint
    || (await artifactHealth(root)).length !== 0
}

export async function availableRootPort(preferred = 8080) {
  // Separate cloned checkouts have distinct data stores, so they can run in
  // parallel. Do not take over an existing Root on 8080 or kill its Session.
  const probe = port => new Promise(resolvePort => {
    const server = createServer()
    server.once("error", () => resolvePort(null))
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const chosen = server.address().port
      server.close(() => resolvePort(chosen))
    })
  })
  return (await probe(preferred)) ?? await probe(0)
}

async function run(executable, args, cwd, env) {
  console.log("[App] " + args.join(" "))
  await new Promise((done, fail) => {
    const child = spawn(executable, args, { cwd, env, stdio: "inherit", windowsHide: false })
    child.once("error", fail)
    child.once("exit", (code, signal) => code === 0 ? done()
      : fail(Error(`Command failed: ${args.join(" ")} (exit=${code}, signal=${signal})`)))
  })
}

const setupSteps = (root, env) => [
  [process.execPath, [join(root, "scripts/bootstrap-dependencies.mjs")]],
  [process.execPath, [join(root, "scripts/native-bootstrap.mjs")]],
  ["cargo", ["build", "--locked", "--release", "--manifest-path", join(root, "session-backend/Cargo.toml"), "--target-dir", join(root, "session-backend/build")]],
  ["cargo", ["build", "--locked", "--release", "--manifest-path", join(root, "workspace-backend/Cargo.toml"), "--target-dir", join(root, "workspace-backend/build")]],
  ["cargo", ["build", "--locked", "--release", "--manifest-path", join(root, "host/runtime/Cargo.toml"), "--target-dir", join(root, "host/runtime/target")]],
  [process.execPath, [npmCli(root, env), "--version"]],
  [process.execPath, [npmCli(root, env), "run", "build:js", "--prefix", join(root, "host/desktop")]],
  [process.execPath, [npmCli(root, env), "run", "build", "--prefix", join(root, "plugins/native-mcp")]],
  [process.execPath, [npmCli(root, env), "run", "build", "--prefix", join(root, "plugins/terminal")]],
  [process.execPath, [npmCli(root, env), "run", "typecheck", "--prefix", join(root, "workspace-frontend")]],
  [process.execPath, [npmCli(root, env), "run", "typecheck", "--prefix", join(root, "host/desktop")]],
  [process.execPath, [join(root, "scripts/verify.mjs"), "quick"]],
]

export async function main(args = process.argv.slice(2), root = repository) {
  if (args.some(arg => !["--plan", "--setup-only", "--force"].includes(arg)))
    throw Error("Usage: npm run app [-- --plan|--setup-only|--force]")
  if (process.platform !== "win32" && !args.includes("--plan"))
    throw Error("Homegrowth Desktop currently requires Windows and a CMake/MSVC toolchain")
  if (!args.includes("--plan")) {
    if (process.arch !== "x64" || Number.parseInt(process.versions.node, 10) < 24)
      throw Error("One-command bootstrap requires Windows x64 and Node.js 24 or newer")
    let cmakeVersion
    try {
      cmakeVersion = execFileSync("cmake", ["--version"], { cwd: root, encoding: "utf8" })
    } catch {
      throw Error("CMake 3.25+ is required before setup. Install CMake and Visual Studio C++ Build Tools")
    }
    const match = /^cmake version (\d+)\.(\d+)/m.exec(cmakeVersion)
    if (!match || Number(match[1]) < 3 || Number(match[1]) === 3 && Number(match[2]) < 25)
      throw Error("CMake 3.25+ is required for Native Windows bootstrap")
  }
  const env = instanceEnvironment(root)
  const steps = setupSteps(root, env)
  if (args.includes("--plan")) {
    console.log("One-command setup in " + root)
    for (const [executable, arguments_] of steps) console.log("  " + executable + " " + arguments_.join(" "))
    console.log("  node scripts/start-all.mjs  # open Electron")
    return
  }
  const fingerprint = checkoutFingerprint(root)
  if (args.includes("--force") || await needsSetup({ root, fingerprint })) {
    console.log("[App] Setting up this checkout (dependencies, local C++ Native, Rust Root, Rust Chat, Rust Host Runtime and Desktop)")
    for (const [executable, arguments_] of steps) await run(executable, arguments_, root, env)
    const missing = await artifactHealth(root)
    if (missing.length) throw Error("Setup incomplete; missing artifacts: " + missing.join(", "))
    await mkdir(join(root, ".local"), { recursive: true })
    const marker = join(root, ".local", "app-setup.json")
    const temporary = marker + ".tmp"
    // Some native/package generators can touch tracked manifests during the
    // initial build. Capture the *resulting* checkout fingerprint so the next
    // `npm run app` does not rebuild everything unnecessarily.
    await writeFile(temporary, JSON.stringify({ version: 1,
      fingerprint: checkoutFingerprint(root), at: new Date().toISOString() }))
    await rename(temporary, marker)
    console.log("[App] Checkout setup complete")
  } else console.log("[App] Existing checkout build verified; skipping installation")
  if (args.includes("--setup-only")) return
  const rootPort = await availableRootPort()
  if (!rootPort) throw Error("Could not reserve an available localhost Root port")
  env.HH_ROOT_API_PORT = String(rootPort)
  console.log("[App] Starting this checkout on 127.0.0.1:" + rootPort)
  await run(process.execPath, [join(root, "scripts/start-all.mjs")], root, env)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main().catch(cause => { console.error("[App] " + cause.message); process.exitCode = 1 })
