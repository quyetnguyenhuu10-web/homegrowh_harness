import { build } from "esbuild"
import { existsSync } from "node:fs"
import { cp, copyFile, mkdir, readFile, realpath } from "node:fs/promises"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"
import { parse } from "smol-toml"
import { installedBinDirectory } from "../../../scripts/runtime-install.mjs"
import { syncRendererSdkCopies } from "../../../scripts/bootstrap-dependencies.mjs"
const root = fileURLToPath(new URL("..", import.meta.url))
// Run npm's JS CLI directly instead of repeatedly launching cmd.exe from a
// synchronous Node child. Windows cmd.exe can transiently fail with ENOENT
// during large builds, even while the shell itself remains available.
const npmCli = process.env.npm_execpath
  || resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
if (!existsSync(npmCli)) throw Error("Node npm-cli.js is required for desktop build")
const npmBuild = cwd => new Promise((done, fail) => {
  if (!existsSync(resolve(cwd, "package.json")))
    return fail(Error(`Missing build package: ${cwd}`))
  const child = spawn(process.execPath, [npmCli, "run", "build"], {
    cwd, stdio: "inherit", windowsHide: true,
  })
  child.once("error", fail)
  child.once("close", (code, signal) => code === 0 ? done() :
    fail(Error(`Build failed in ${cwd}: exit=${code}, signal=${signal}`)))
})
// Build independent Session/SQLite/MCP libraries. Only the Chat Workspace
// descriptor is a plugin; native Session/PTY workers retain real IPC.
// The managed worker imports @hh/plugin/dist; rebuild its loader and manifest
// schema before launching any extension (including standalone process mode).
await npmBuild(`${root}/../../package/error_contract`)
// npm file: dependencies can be copied, rather than symlinked, on Windows.
// Keep the Host's public protocol artifact synchronized before bundling its
// main/preload pair (especially the draft-surface/selection contract).
const protocolPackage = resolve(root, "../../package/desktop_protocol")
await npmBuild(protocolPackage)
for (const owner of [root, resolve(root, "../runtime"), resolve(root, "../../workspace-frontend"),
  resolve(root, "../../plugins/chat-workspace")]) {
  const installedProtocol = resolve(owner, "node_modules/@hh/desktop-protocol")
  if (existsSync(installedProtocol) && await realpath(installedProtocol) !== await realpath(protocolPackage)) {
    await copyFile(resolve(protocolPackage, "package.json"), resolve(installedProtocol, "package.json"))
    await cp(resolve(protocolPackage, "dist"), resolve(installedProtocol, "dist"), { recursive: true, force: true })
  }
}
await npmBuild(`${root}/../../package/plugin`)
await npmBuild(resolve(root, "../runtime"))
await npmBuild(`${root}/../../lib/session-runtime-v2`)
await npmBuild(`${root}/../../lib/conversation-store`)
// The native Tool Runtime launches the deployed worker in the installed bin/, NOT
// package/tools/dist. Keep it synchronized when building only Desktop JS;
// otherwise new schemas execute against stale worker implementations.
const toolPackage = resolve(root, "../../package/tools")
const deployedToolWorker = resolve(installedBinDirectory(), "tool_runtime_tools")
await npmBuild(toolPackage)
await cp(resolve(toolPackage, "dist"), deployedToolWorker, { recursive: true, force: true })
if (!existsSync(resolve(deployedToolWorker, "node_modules"))) {
  await cp(resolve(toolPackage, "node_modules"), resolve(deployedToolWorker, "node_modules"),
    { recursive: true, force: true })
}
await mkdir(resolve(deployedToolWorker, "src/tool_groups"), { recursive: true })
for (const relativePath of [
  "src/tool_definitions.json",
  "src/tool_groups/standard.json",
  "src/tool_groups/computer_use.json",
]) {
  await copyFile(resolve(toolPackage, relativePath), resolve(deployedToolWorker, relativePath))
}
await copyFile(resolve(toolPackage, "package.json"), resolve(deployedToolWorker, "package.json"))
const extensionConfig = parse(await readFile(resolve(root, "../../configs/extension.toml"), "utf8"))
if (extensionConfig.version !== 1 || !Array.isArray(extensionConfig.extension))
  throw Error("Invalid configs/extension.toml")
const extensionNames = new Set()
for (const item of extensionConfig.extension) {
  if (typeof item?.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(item.id) ||
    extensionNames.has(item.id)) throw Error("Invalid or duplicate extension package id")
  extensionNames.add(item.id)
  if (item.view === "service.models") continue // Data-only provider, no UI assets.
  // Build each declared extension at its own package boundary.
  const packageDirectory = typeof item.directory === "string"
    && /^[a-z][a-z0-9_-]*$/.test(item.directory) ? item.directory : item.id
  await npmBuild(resolve(root, "../../plugins", packageDirectory))
}
await mkdir(`${root}/dist`, { recursive: true })
// Bundle the actual Public owners as Electron's entrypoints. The retired
// main/preload forwarding shims added source-role dependencies without owning
// any startup or preload authority. Keep Electron's installed output names.
await build({ entryPoints: { main: `${root}/src/desktop_host.public.ts`,
  preload: `${root}/src/desktop_preload.public.ts`,
  workspace_frontend_preload: `${root}/src/workspace_frontend_preload.public.ts`,
  desktop_application_preload: `${root}/src/desktop_application_preload.public.ts`,
  desktop_update_overlay_preload: `${root}/src/desktop_update_overlay_preload.public.ts`,
  chat_surface_preload: `${root}/src/chat_surface_preload.public.ts` },
  bundle: true, platform: "node", format: "cjs", outdir: `${root}/dist`,
  outExtension: { ".js": ".cjs" }, external: ["electron"],
  loader: { ".css": "text" }, sourcemap: true })
// The Chat Workspace browser resolver loads the workspace's built SDK, not
// its npm file: install. Rebuild from source before bundling the renderer so
// restored scroll/controller contracts cannot mix with stale generated JS.
for (const name of ["file-explorer-icons", "composer-selection-core", "chat-client", "chat-presentation-core", "chat-ui-react"])
  await npmBuild(resolve(root, "../../package", name))
await syncRendererSdkCopies()
const applications = spawnSync(process.execPath, [resolve(root, "scripts/build-app-renderers.mjs")], {
  cwd: root, stdio: "inherit", windowsHide: true,
})
if (applications.error) throw applications.error
if (applications.status !== 0) process.exit(applications.status ?? 1)
const renderer = spawnSync(process.execPath, ["scripts/build-desktop.mjs"], {
  cwd: `${root}/../../plugins/chat-workspace`, stdio: "inherit", windowsHide: true,
})
if (renderer.error) throw renderer.error
if (renderer.status !== 0) process.exit(renderer.status ?? 1)
