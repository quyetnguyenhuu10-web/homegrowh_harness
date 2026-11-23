import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const directory = resolve(import.meta.dir, "../src")
const source = (name: string) => readFileSync(join(directory, name), "utf8")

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
  const supports = files.filter(name => /^desktop_host\.[a-z][a-z_]*\.support_public\.ts$/.test(name))
  expect(supports.sort()).toEqual([
    "desktop_host.agent_deploy.support_public.ts",
    "desktop_host.agent_renderer.support_public.ts",
    "desktop_host.extension_commands.support_public.ts",
    "desktop_host.extension_package.support_public.ts",
    "desktop_host.job_owner.support_public.ts",
    "desktop_host.models.support_public.ts",
    "desktop_host.panel_lifecycle.support_public.ts",
    "desktop_host.system_ipc.support_public.ts",
    "desktop_host.workspace_runtime.support_public.ts",
  ])
  const publicHost = source("desktop_host.public.ts")
  for (const name of supports) {
    expect(publicHost).toContain("./" + name.replace(/\.ts$/, ".js"))
    const implementation = source(name)
    expect(implementation).not.toMatch(/from\s+["']\.\/desktop_host\.[^"']+\.support_public\.js["']/)
  }
  expect(source("desktop_host.panel_lifecycle.support_public.ts"))
    .toContain("const retainedPanels = new Map<string, DesktopPanel>()")
  expect(publicHost).not.toContain("const retainedPanels =")
  expect(publicHost).not.toContain("let panelSwitchRevision")
  expect(publicHost).not.toContain("let repositoryDispatch")
})

test("Desktop connects to external Root and Chat instead of owning their process lifecycle", () => {
  const publicHost = source("desktop_host.public.ts")
  const workspace = source("desktop_host.workspace_runtime.support_public.ts")
  expect(publicHost).toContain("await launchWorkspace()")
  expect(workspace).toContain("async function launchWorkspace()")
  expect(workspace).toContain('argument("--backend-url")')
  expect(workspace).toContain('argument("--chat-model-url")')
  expect(workspace).not.toContain("spawn(")
  expect(workspace).not.toContain("node:child_process")
  expect(workspace).not.toContain("desktopJobOwner(")
  expect(workspace).not.toContain("job_owner.support_public")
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
