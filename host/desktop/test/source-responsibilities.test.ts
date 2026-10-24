import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const directory = resolve(import.meta.dir, "../src")
const source = (name: string) => readFileSync(join(directory, name), "utf8")

test("Electron entrypoints contain no feature ownership or request handlers", () => {
  const main = source("main.ts")
  const preload = source("preload.ts")
  expect(main.replaceAll("\r\n", "\n").trim())
    .toBe('import { startDesktopHost } from "./desktop_host.public.js"\n\nstartDesktopHost()')
  expect(preload).toContain('import "./desktop_preload.public.js"')
  for (const shim of [main, preload]) {
    expect(shim).not.toContain("ipcMain.")
    expect(shim).not.toContain("ipcRenderer.")
    expect(shim).not.toContain("new BrowserWindow(")
    expect(shim).not.toContain("spawn(")
  }
})

test("only Public composition imports support groups; support groups never import each other", () => {
  const files = readdirSync(directory).filter(name => name.endsWith(".ts"))
  const supports = files.filter(name => /^desktop_host\.[a-z][a-z_]*\.support_public\.ts$/.test(name))
  expect(supports.sort()).toEqual([
    "desktop_host.agent_deploy.support_public.ts",
    "desktop_host.agent_renderer.support_public.ts",
    "desktop_host.extension_commands.support_public.ts",
    "desktop_host.extension_package.support_public.ts",
    "desktop_host.extension_setup.support_public.ts",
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
