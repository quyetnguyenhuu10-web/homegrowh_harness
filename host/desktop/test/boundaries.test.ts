import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve, join } from "node:path"

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sources(join(directory, entry.name)) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [join(directory, entry.name)] : [])
}
test("Desktop Host never imports any plugin implementation or type, including UI", () => {
  for (const file of [...sources(resolve(import.meta.dir, "../src")), ...sources(resolve(import.meta.dir, "../../renderer/src")), ...sources(resolve(import.meta.dir, "../../renderer/applications"))]) {
    const imports = [...readFileSync(file, "utf8").matchAll(/\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)].map(match => match[1])
    expect(imports.filter(path => /(?:^|\/)plugins\//.test(path) || /@hh\/(ui|database|session-api)/.test(path))).toEqual([])
  }
})
test("Chat Workspace renderer depends on its own presenters and neutral wire, never Host/Session/DB", () => {
  for (const file of sources(resolve(import.meta.dir, "../../../workspace-frontend/src/ui"))) {
    const imports = [...readFileSync(file, "utf8").matchAll(/\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)].map(match => match[1])
    // A workspace-owned host_adapter is an allowed bridge. Forbid actual
    // imports across the Host/Session/DB directory boundary, not a basename.
    expect(imports.filter(path => /(?:^|\/)(?:host\/|plugins\/(?:database|session-api)(?:\/|$)|package\/sessions(?:\/|$))/.test(path))).toEqual([])
  }
})

test("Desktop titlebar matches Navigation without a top separator, while resize border remains", () => {
  const root = resolve(import.meta.dir, "../../..")
  const main = readFileSync(join(root, "host/desktop/src/desktop_host.public.ts"), "utf8")
  const html = readFileSync(join(root, "workspace-frontend/src/ui/index.html"), "utf8")
  const desktop = readFileSync(join(root, "workspace-frontend/src/ui/styles.css"), "utf8")
  const hostCss = readFileSync(join(root, "host/renderer/src/desktop_shell.css"), "utf8")
  const navigation = readFileSync(join(root, "package/chat-ui-react/src/presentation/navigation/styles.css"), "utf8")
  expect(main).toContain('titleBarStyle: "hidden"')
  expect(main).toContain('titleBarOverlay: { color: "#222222", symbolColor: "#f0f0f0", height: 32 }')
  expect(main).toContain('title: "Homegrowth Harness"')
  expect(html).toContain('<title>Homegrowth Harness</title>')
  expect(html).toContain('<div class="desktop-titlebar"></div>')
  expect(html).not.toContain('Homegrowh Desktop')
  expect(hostCss).toMatch(/\.desktop-titlebar\s*\{[^}]*height: var\(--hh-desktop-topbar-height\);[^}]*background: #222222;/)
  const frameCss = readFileSync(join(root, "host/renderer/src/workspace_frame.css"), "utf8")
  expect(frameCss).toContain('--hh-home-rail-bg:#222222;')
  expect(frameCss).toContain('#hh-host-workspace { background:#222222; }')
  expect(hostCss).toMatch(/\.desktop-titlebar\s*\{[^}]*-webkit-app-region: drag;/)
  expect(hostCss).toMatch(/html, body\s*\{[^}]*--hh-desktop-topbar-height: 44px;/)
  // Native caption controls remain in their original row while the painted
  // titlebar height follows the reference.
  const topbarHeight = Number(hostCss.match(/--hh-desktop-topbar-height: (\d+)px/)?.[1])
  const controlsHeight = Number(main.match(/titleBarOverlay: \{[^}]*height: (\d+)/)?.[1])
  expect(topbarHeight - controlsHeight).toBe(12)
  expect(hostCss).toMatch(/body > #root\s*\{[^}]*position: absolute;[^}]*inset: var\(--hh-desktop-topbar-height\) 0 0;[^}]*height: auto;/)
  expect(hostCss).toMatch(/\.hh-workspace-topbar-outlet\s*\{[^}]*top:3px; height:32px;/)
  const historyCss = readFileSync(join(root, "host/renderer/src/navigation_history.css"), "utf8")
  expect(historyCss).toMatch(/\.desktop-titlebar \.hh-titlebar-history\s*\{[^}]*top: 3px;[^}]*height: 32px;/)
  expect(desktop).toMatch(/\.hh-chat-layout > \.hh-chat-pane > \.hh-chat-container\s*\{[^}]*border-top: 1px solid #262626/)
  expect(navigation).toContain('--ui-panel: #161616')
  const leftPanel = navigation.match(/\.hh-ui\.hh-chat-layout > \.left-panel-host\s*\{([^}]*)\}/)?.[1] ?? ""
  expect(leftPanel).not.toContain("border-top")
  expect(leftPanel).toContain("border-right")
})
