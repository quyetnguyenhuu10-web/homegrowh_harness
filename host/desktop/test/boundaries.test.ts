import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve, join } from "node:path"

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sources(join(directory, entry.name)) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [join(directory, entry.name)] : [])
}
test("Desktop Host never imports any plugin implementation or type, including UI", () => {
  for (const file of sources(resolve(import.meta.dir, "../src"))) {
    const imports = [...readFileSync(file, "utf8").matchAll(/\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)].map(match => match[1])
    expect(imports.filter(path => /(?:^|\/)plugins\//.test(path) || /@hh\/(ui|database|session-api)/.test(path))).toEqual([])
  }
})
test("Chat Workspace renderer depends on its own presenters and neutral wire, never Host/Session/DB", () => {
  for (const file of sources(resolve(import.meta.dir, "../../../package/chat-workspace/src/ui"))) {
    const imports = [...readFileSync(file, "utf8").matchAll(/\b(?:from\s*|import\s*\()\s*["']([^"']+)["']/g)].map(match => match[1])
    expect(imports.filter(path => /(?:^|\/)(host|plugins\/(database|session-api)|package\/sessions)/.test(path))).toEqual([])
  }
})

test("Desktop titlebar matches Navigation without a top separator, while resize border remains", () => {
  const root = resolve(import.meta.dir, "../../..")
  const main = readFileSync(join(root, "host/desktop/src/desktop_host.public.ts"), "utf8")
  const html = readFileSync(join(root, "package/chat-workspace/src/ui/index.html"), "utf8")
  const desktop = readFileSync(join(root, "package/chat-workspace/src/ui/styles.css"), "utf8")
  const hostCss = readFileSync(join(root, "host/desktop/src/desktop_shell.css"), "utf8")
  const navigation = readFileSync(join(root, "package/chat-workspace/src/presentation/navigation/styles.css"), "utf8")
  expect(main).toContain('titleBarStyle: "hidden"')
  expect(main).toContain('titleBarOverlay: { color: "#161616", symbolColor: "#ececec", height: 32 }')
  expect(main).toContain('title: "Homegrowth Harness"')
  expect(html).toContain('<title>Homegrowth Harness</title>')
  expect(html).toContain('<div class="desktop-titlebar"></div>')
  expect(html).not.toContain('Homegrowh Desktop')
  expect(hostCss).toMatch(/\.desktop-titlebar\s*\{[^}]*background: #181818;/)
  expect(hostCss).toMatch(/\.desktop-titlebar\s*\{[^}]*-webkit-app-region: drag;/)
  expect(hostCss).toMatch(/body > #root\s*\{[^}]*position: absolute;[^}]*inset: 32px 0 0;[^}]*height: auto;/)
  expect(desktop).toMatch(/\.hh-chat-layout > \.hh-chat-pane > \.hh-chat-container\s*\{[^}]*border-top: 1px solid #262626/)
  expect(navigation).toContain('--ui-panel: #161616')
  const leftPanel = navigation.match(/\.hh-ui \.left-panel-host\s*\{([^}]*)\}/)?.[1] ?? ""
  expect(leftPanel).not.toContain("border-top")
  expect(leftPanel).toContain("border-right")
})
