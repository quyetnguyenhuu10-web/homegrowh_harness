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

test("Desktop support groups never import each other; Rust is the sole runtime owner", () => {
  const files = readdirSync(directory)
  const supports = files.filter(name => /^desktop_host\.[a-z][a-z_]*\.support_public\.ts$/.test(name))
  expect(supports.sort()).toEqual([
    "desktop_host.job_owner.support_public.ts",
    "desktop_host.system_ipc.support_public.ts",
  ])
  const main = source("desktop_host.public.ts")
  for (const name of supports) {
    expect(main).toContain("./" + name.replace(/\.ts$/, ".js"))
    expect(source(name)).not.toMatch(/from\s+["'][^"']*desktop_host\.[^"']+\.support_public\.js["']/)
  }
  expect(readdirSync(runtimeDirectory).filter(name => /\.[cm]?[jt]sx?$/.test(name))).toEqual([])
  expect(existsSync(join(runtimeDirectory,"../package.json"))).toBe(false)
  expect(existsSync(join(runtimeDirectory,"../tsconfig.json"))).toBe(false)
  expect(existsSync(join(runtimeDirectory,"../Cargo.toml"))).toBe(true)
  expect(main).toContain('from "./host_runtime_client.public.js"')
  expect(main).not.toMatch(/createHostRuntime|\.\.\/\.\.\/runtime\/src|const retainedPanels =|let panelSwitchRevision|let repositoryDispatch/)
  const client = source("host_runtime_client.public.ts")
  expect(client).not.toMatch(/spawn\(|node:child_process|node:fs|node:http|createServer\(/)
  expect(main).toContain("Missing Rust Host Runtime capability")
  expect(main).toContain("return createRemoteHostRuntime(hostRuntimeUrl, hostRuntimeToken)")
  expect(main).toContain("await runtime.start()")
  const workspace = runtimeSource("workspace.rs")
  expect(workspace).toContain('join("/chat/index.html")')
  expect(workspace).toContain('join("/v1/chat/requests")')
  expect(workspace).not.toMatch(/std::process::Command|tokio::process|\.spawn\(/)
  for (const removed of ["/v1/host/renderer", "notifyRenderer", "onDisconnect", "host_runtime_disconnect", "extension-agent-ack"]) {
    expect(main + client + runtimeSource("runtime.rs")).not.toContain(removed)
  }
})

test("Desktop extension IPC authenticates main-owned HTTP requests and closes local surfaces", () => {
  const main = source("desktop_host.public.ts")
  const client = source("host_runtime_client.public.ts")
  for (const channel of ["desktop:extensions-list", "desktop:extensions-open", "desktop:extension-surface"]) {
    expect(main).toContain('ipcMain.handle("'+channel+'"')
    expect(main.slice(main.indexOf('ipcMain.handle("'+channel+'"'),main.indexOf('ipcMain.handle("'+channel+'"')+1000)).toContain("sender(event)")
  }
  expect(client).toContain('extensionHttp("/extensions")')
  expect(client).toContain('extensionHttp("/extensions/open",input)')
  expect(main+client).not.toMatch(/extension_command|instance_request|extensionCommand/)
  expect(client).toContain('extensionHttp("/extensions/close",input)')
  expect(client).toContain('extensionHttp("/extensions/request",input)')
  expect(client).toContain('"vendor_conversation"')
  expect(client).toContain('"refresh_models"')
})
test("Desktop Host role names and stylesheets have one canonical owner", () => {
  const files = [...readdirSync(directory), ...readdirSync(resolve(directory, "../../renderer/src"))]
  for (const retired of [
    "protocol.ts", "layout.owner.ts", "extension_catalog.ts", "extension_agent_control.ts",
    "extension_panel_lifetime.ts", "active_repository_buffer.ts", "layout.css",
    "panel_layout.css", "extension.css", "layout-css.d.ts", "css.d.ts",
  ]) expect(files).not.toContain(retired)
  for (const current of [
    "desktop_protocol.public.ts", "desktop_host.public.ts", "desktop_preload.public.ts",
    "host_panel_layout.owner.ts", "host_runtime_client.public.ts",
    "extension_surface.owner.ts", "extension_surface.contract.ts",
    "active_repository_buffer.owner.ts", "desktop_shell.css",
    "extension_panel.css", "extension_workspace.css", "css_modules.d.ts",
  ]) expect(files).toContain(current)
})
