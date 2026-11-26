/** Install the complete local dependency graph from a fresh checkout.
 *
 * Local file: packages are deliberately packed into the consumer's own
 * node_modules rather than junctioned to another owner's mutable sources.
 * `npm install --ignore-scripts` breaks the install/build cycle; after each
 * SDK build its generated dist is staged into these already installed local
 * packages. This is an install-time operation, never a runtime dependency.
 */
import { spawn } from "node:child_process"
import { cp, copyFile, lstat, realpath } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

export const repository = resolve(fileURLToPath(new URL("..", import.meta.url)))

// Install each independent owner before building and staging SDK artifacts.
export const installOwners = Object.freeze([
  ".", "host/desktop", "host/runtime", "package/error_contract", "package/desktop_protocol",
  "package/file-explorer-icons", "package/chat-ui-react", "package/chat-client",
  "package/chat-presentation-core", "package/composer-selection-core",
  "package/conversation-timeline", "package/conversation-history-pager",
  "package/native-file-lock", "package/file-change-ledger", "lib/mcp-workspace", "lib/message_hub",
  "lib/session-runtime-v2", "lib/parse-token", "lib/tool-status", "package/plugin",
  "lib/conversation-store", "package/session-persistence",
  "workspace-frontend", "lib/priority-transport", "lib/sequence-journal",
  "lib/sequence-replay", "package/tools", "plugins/chat-workspace", "tests/desktop-renderer",
  "plugins/chat-workspace/cli/runtime", "plugins/chat-workspace/cli/tui",
  "plugins/camera", "plugins/browser", "plugins/github", "plugins/open-file",
  "plugins/codex_gateway", "plugins/antigravity", "plugins/native-mcp",
  "plugins/terminal", "package/vendor-tab-ui", "package/harness-gateway",
])

export const sdkBuildOwners = Object.freeze([
  "package/error_contract", "package/desktop_protocol", "package/file-explorer-icons",
  "package/chat-ui-react", "package/chat-client", "package/chat-presentation-core",
  "package/composer-selection-core", "package/conversation-timeline",
  "package/conversation-history-pager", "package/native-file-lock",
  "package/file-change-ledger", "lib/mcp-workspace", "lib/session-runtime-v2",
  "lib/parse-token", "lib/tool-status", "package/plugin", "lib/conversation-store",
  "package/session-persistence",
  "lib/priority-transport",
  "lib/sequence-journal", "lib/sequence-replay", "package/harness-gateway",
  "package/vendor-tab-ui", "host/runtime",
])

export const npmCli = (root = repository, env = process.env) => {
  if (env.npm_execpath && existsSync(env.npm_execpath)) return env.npm_execpath
  const candidates = [
    resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    resolve(root, "node_modules/npm/bin/npm-cli.js"),
  ]
  const cli = candidates.find(existsSync)
  if (!cli) throw Error("npm CLI not found. Start with `npm run app` from Node.js 24 or newer.")
  return cli
}

async function run(executable, args, cwd, env) {
  await new Promise((done, fail) => {
    const child = spawn(executable, args, { cwd, env, stdio: "inherit", windowsHide: true })
    child.once("error", fail)
    child.once("exit", (code, signal) => code === 0 ? done()
      : fail(Error(`${args.join(" ")} failed (exit=${code}, signal=${signal})`)))
  })
}

const pathKey = path => process.platform === "win32" ? path.toLowerCase() : path

async function requireOrdinaryCopyPath(path) {
  try {
    await lstat(path)
  } catch (cause) {
    if (cause.code === "ENOENT") return
    throw cause
  }
  if (pathKey(await realpath(path)) !== pathKey(path))
    throw Error(`Refusing to overwrite an unexpected SDK link: ${path}`)
}

async function copyBuiltLocalDependencies(root, owner, refreshNames) {
  const targetRoot = resolve(root, owner)
  const packageJson = JSON.parse(readFileSync(join(targetRoot, "package.json"), "utf8"))
  const declared = { ...packageJson.dependencies, ...packageJson.devDependencies,
    ...packageJson.optionalDependencies }
  for (const [name, dependency] of Object.entries(declared)) {
    if (typeof dependency !== "string" || !dependency.startsWith("file:")) continue
    if (refreshNames && !refreshNames.has(name)) continue
    const fromRoot = resolve(targetRoot, dependency.slice(5))
    const withinRoot = fromRoot.toLowerCase().startsWith(root.toLowerCase() + "\\")
      || fromRoot.toLowerCase().startsWith(root.toLowerCase() + "/")
    if (!withinRoot) throw Error(`Local package outside checkout: ${name}`)
    const from = join(fromRoot, "dist")
    const toPackage = join(targetRoot, "node_modules", name)
    if (refreshNames && (!existsSync(from) || !existsSync(toPackage)))
      throw Error(`Missing built or installed SDK ${name} in ${owner}; install and build dependencies first`)
    if (!existsSync(from) || !existsSync(toPackage)) continue
    const to = join(toPackage, "dist")
    if (refreshNames) {
      const source = await realpath(fromRoot)
      const installed = await realpath(toPackage)
      // A legitimate npm junction into the producer already exposes its
      // current manifest and generated artifacts; never copy onto itself.
      if (pathKey(source) === pathKey(installed)) continue
      const expected = join(await realpath(targetRoot), "node_modules", name)
      if (pathKey(installed) !== pathKey(expected))
        throw Error(`Refusing to overwrite an unexpected SDK link: ${toPackage}`)
      const sourceManifest = join(source, "package.json")
      const installedManifest = join(installed, "package.json")
      await requireOrdinaryCopyPath(installedManifest)
      if (JSON.parse(readFileSync(sourceManifest, "utf8")).name !== name ||
        JSON.parse(readFileSync(installedManifest, "utf8")).name !== name)
        throw Error(`SDK package identity mismatch: ${name}`)
      await requireOrdinaryCopyPath(join(installed, "dist"))
      await cp(join(source, "dist"), join(installed, "dist"), { force: true, recursive: true })
      // desktop_protocol also publishes browser entrypoints from src.
      if (name === "@hh/desktop-protocol") {
        await requireOrdinaryCopyPath(join(installed, "src"))
        await cp(join(source, "src"), join(installed, "src"), { force: true, recursive: true })
      }
      await copyFile(sourceManifest, installedManifest)
      continue
    }
    // npm may use junctions for file: packages even with --install-links.
    // A junction into the actual source already exposes the fresh dist;
    // copying it onto itself raises ERR_FS_CP_EINVAL on Windows.
    if (existsSync(to) && (await realpath(from)).toLowerCase()
      === (await realpath(to)).toLowerCase()) continue
    await cp(from, to, { force: true, recursive: true })
  }
}

/** Explicit developer build operation. Refresh the installed public export
 * maps and artifacts, without reinstalling npm dependencies or changing links.
 * This keeps TypeScript/tests in each independent renderer consumer on the
 * same SDK version that the browser bundle resolves from the producer. */
export async function syncRendererSdkCopies({ root = repository } = {}) {
  const sdkNames = new Set(["@hh/error-contract", "@hh/desktop-protocol",
    "@hh/file-explorer-icons", "@hh/composer-selection-core",
    "@hh/chat-client", "@hh/chat-presentation-core", "@hh/chat-ui-react"])
  for (const owner of ["workspace-frontend", "plugins/chat-workspace", "tests/desktop-renderer"])
    await copyBuiltLocalDependencies(resolve(root), owner, sdkNames)
}

async function stageVisibleDependencies(root, owner) {
  // TypeScript's NodeNext resolver walks up parent node_modules directories.
  // Stage each local SDK without borrowing another owner's dist.
  let current = resolve(root, owner)
  while (current === root || current.startsWith(root + sep)) {
    if (existsSync(join(current, "package.json")))
      await copyBuiltLocalDependencies(root, relative(root, current) || ".")
    if (current === root) break
    current = dirname(current)
  }
}

export async function prepareDependencies({ root = repository, env = process.env,
  execute = run, log = console.log } = {}) {
  root = resolve(root)
  const cli = npmCli(root, env)
  const installed = { ...env, npm_execpath: cli }
  for (const owner of installOwners) {
    const cwd = resolve(root, owner)
    if (!existsSync(join(cwd, "package.json")))
      throw Error(`Missing package.json in ${owner}`)
    log(`[Setup] npm dependencies: ${owner}`)
    // Avoid stale lock metadata changing on checkout and avoid premature
    // dependency lifecycle builds (notably error_contract before TypeScript).
    // `--package-lock=false` also prevents npm consulting a damaged old TUI
    // lock for the private @hh/message-hub file: package.
    await execute(process.execPath, [cli, "install", "--prefix", cwd,
      "--package-lock=false", "--ignore-scripts", "--install-links=true",
      "--include=dev", "--no-audit", "--no-fund"], root, installed)
  }
  for (const owner of sdkBuildOwners) {
    log(`[Setup] SDK build: ${owner}`)
    await stageVisibleDependencies(root, owner)
    await execute(process.execPath, [cli, "run", "build", "--prefix", resolve(root, owner)], root, installed)
  }
  // Keep every packaged SDK current in each independent owner. The source
  // package is authoritative; this step never rewrites its implementation.
  for (const owner of installOwners) await copyBuiltLocalDependencies(root, owner)
  const electronInstall = join(root, "host/desktop/node_modules/electron/install.js")
  const electronBinary = join(root, "host/desktop/node_modules/electron/dist/electron.exe")
  if (!existsSync(electronBinary)) {
    if (!existsSync(electronInstall)) throw Error("Electron package was not installed")
    log("[Setup] Install Electron binary")
    await execute(process.execPath, [electronInstall], root, installed)
  }
  if (!existsSync(electronBinary)) throw Error("Electron executable was not installed")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 3 && process.argv[2] === "--sync-renderer-sdks")
    await syncRendererSdkCopies()
  else if (process.argv.length === 2) await prepareDependencies()
  else throw Error("Usage: node scripts/bootstrap-dependencies.mjs [--sync-renderer-sdks]")
}
