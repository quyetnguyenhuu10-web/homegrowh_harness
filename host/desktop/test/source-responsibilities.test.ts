import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const directory = resolve(import.meta.dir, "../src")
const runtimeDirectory = resolve(directory, "../../runtime/src")
const source = (name: string) => readFileSync(join(directory, name), "utf8")
const runtimeSource = (name: string) => readFileSync(join(runtimeDirectory, name), "utf8")

test("Electron bundles Public owners directly, with one Host startup and one preload authority", () => {
  const build = readFileSync(resolve(directory, "../scripts/build.mjs"), "utf8")
  const main = source("desktop_host.public.ts")
  const preload = source("desktop_preload.public.ts")
  expect(existsSync(join(directory, "main.ts"))).toBe(false)
  expect(existsSync(join(directory, "preload.ts"))).toBe(false)
  const startupFixture = readFileSync(resolve(directory, "../../../plugins/chat-workspace/scripts/check-desktop-startup.mjs"), "utf8")
  expect(startupFixture).toContain("host/desktop/src/desktop_preload.public.ts")
  expect(build).toContain('main: `${root}/src/desktop_host.public.ts`')
  expect(build).toContain('preload: `${root}/src/desktop_preload.public.ts`')
  expect(build).toContain('outExtension: { ".js": ".cjs" }')
  expect(main.match(/^startDesktopHost\(\)$/gm)).toHaveLength(1)
  expect(main.trimEnd().endsWith("startDesktopHost()")).toBe(true)
  expect(preload).toContain('contextBridge.exposeInMainWorld("hostViewRegistry"')
  expect(preload).toContain('contextBridge.exposeInMainWorld("desktopNative"')
})

test("only Public composition imports support groups; support groups never import each other", () => {
  const files = readdirSync(directory).filter(name => name.endsWith(".ts"))
  const supportName = /^desktop_host\.[a-z][a-z_]*\.support_public\.ts$/
  const supports = files.filter(name => supportName.test(name))
  const shared = [
    "desktop_host.agent_deploy.support_public.ts",
    "desktop_host.extension_package.support_public.ts",
    "desktop_host.models.support_public.ts",
    "desktop_host.panel_lifecycle.support_public.ts",
    "desktop_host.workspace_runtime.support_public.ts",
  ]
  const desktopOnly = [
    "desktop_host.extension_commands.support_public.ts",
    "desktop_host.job_owner.support_public.ts",
    "desktop_host.system_ipc.support_public.ts",
  ]
  expect(supports.sort()).toEqual([...shared, ...desktopOnly].sort())
  expect(readdirSync(runtimeDirectory).filter(name => supportName.test(name)).sort()).toEqual(shared)
  const publicHost = source("desktop_host.public.ts")
  const runtime = runtimeSource("runtime.public.ts")
  for (const name of desktopOnly) {
    expect(publicHost).toContain("./" + name.replace(/\.ts$/, ".js"))
    expect(runtime).not.toContain(name.replace(/\.ts$/, ".js"))
    expect(source(name)).not.toMatch(/from\s+["'][^"']*desktop_host\.[^"']+\.support_public\.js["']/)
  }
  for (const name of shared) {
    const js = name.replace(/\.ts$/, ".js")
    expect(runtime).toContain("./" + js)
    expect(publicHost).not.toContain(js)
    // Existing imports may use the compatibility entry, but it contains no
    // second implementation or independent state owner.
    expect(source(name).replace(/^\/\/.*$/gm, "").trim()).toBe(`export * from "../../runtime/src/${js}"`)
    expect(runtimeSource(name)).not.toMatch(/from\s+["'][^"']*desktop_host\.[^"']+\.support_public\.js["']/)
  }
  expect(publicHost).toContain('from "../../runtime/src/runtime.public.js"')
  expect(publicHost).toContain('from "../../runtime/src/client.public.js"')
  expect(runtime).not.toMatch(/from\s+["']electron["']/)
  expect(runtimeSource("desktop_host.panel_lifecycle.support_public.ts"))
    .toContain("const retainedPanels = new Map<string, DesktopPanel>()")
  expect(publicHost).not.toContain("const retainedPanels =")
  expect(publicHost).not.toContain("let panelSwitchRevision")
  expect(publicHost).not.toContain("let repositoryDispatch")
})

test("Desktop connects to external Root and Chat instead of owning their process lifecycle", () => {
  const publicHost = source("desktop_host.public.ts")
  const runtime = runtimeSource("runtime.public.ts")
  const client = runtimeSource("client.public.ts")
  const workspace = runtimeSource("desktop_host.workspace_runtime.support_public.ts")
  expect(publicHost).toContain("await runtime.start()")
  expect(publicHost).toContain("return createRemoteHostRuntime(hostRuntimeUrl, hostRuntimeToken)")
  expect(publicHost).toContain("return createHostRuntime({ root, profile, argument, extensionHostToken })")
  for (const removed of ["/v1/host/renderer", "notifyRenderer", "onDisconnect", "host_runtime_disconnect", "extension-agent-ack"]) {
    expect(publicHost + client + runtime).not.toContain(removed)
  }
  expect(runtime).toContain("await launchWorkspace()")
  expect(workspace).toContain("async function launchWorkspace()")
  // --backend-url was retired before extraction; the current model endpoint
  // remains mandatory and the renderer URL derives from the same origin.
  expect(workspace).toContain('argument("--chat-model-url")')
  expect(workspace).toContain('new URL("/chat/index.html", endpoint)')
  for (const implementation of [workspace, runtime, client]) {
    expect(implementation).not.toContain("spawn(")
    expect(implementation).not.toContain("node:child_process")
    expect(implementation).not.toContain("desktopJobOwner(")
    expect(implementation).not.toContain("job_owner.support_public")
  }
})

test("Desktop extension IPC authenticates the sender and delegates to the single Runtime owner", () => {
  const main = source("desktop_host.public.ts")
  const adapter = source("desktop_host.extension_commands.support_public.ts")
  const runtime = runtimeSource("runtime.public.ts")
  const commands = runtimeSource("extension_commands.public.ts")
  expect(main).toContain("registerDesktopExtensionCommands({ sender, resultError, handle: runtime.extensionCommand })")
  expect(main).toContain("const sendChat = runtime.chatRequest")
  expect(main).toContain("runtime.setLifecycle(request.extensionId, request.switchLifecycle)")
  expect(adapter).toContain('ipcMain.handle("desktop:extension-command"')
  expect(adapter).toMatch(/deps\.sender\(event\);\s*return await deps\.handle\(request\)/)
  expect(adapter).not.toMatch(/createExtensionCatalog|createExtensionRuntimeOwner|registerOwnedModels|uninstallExtensionTransaction/)
  expect(runtime).toContain("const extensionCommand = createExtensionCommands(")
  expect(commands).toContain('request.method === "install"')
  expect(commands).toContain('request.method === "uninstall"')
  expect(commands).toContain('request.method === "vendor_conversation"')
})

test("Desktop Host role names and stylesheets have one canonical owner", () => {
  const files = readdirSync(directory)
  for (const retired of [
    "protocol.ts", "layout.owner.ts", "extension_catalog.ts", "extension_agent_control.ts",
    "extension_panel_lifetime.ts", "active_repository_buffer.ts", "layout.css",
    "panel_layout.css", "extension.css", "layout-css.d.ts", "css.d.ts",
  ]) expect(files).not.toContain(retired)
  for (const current of [
    "desktop_protocol.public.ts", "desktop_host.public.ts", "desktop_preload.public.ts",
    "host_panel_layout.owner.ts", "extension_catalog.owner.ts",
    "extension_agent_control.owner.ts", "extension_panel_reuse.ts",
    "active_repository_buffer.owner.ts", "desktop_shell.css",
    "extension_panel.css", "extension_workspace.css", "css_modules.d.ts",
  ]) expect(files).toContain(current)
})
