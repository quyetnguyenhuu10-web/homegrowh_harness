import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8")

test("production Host mounts a generic contribution outlet and Git owns its named inner frame", () => {
  const preload = source("../../../host/renderer/src/renderer_bootstrap.public.ts")
  const hostViews = source("../../../host/renderer/src/view_contributions.owner.ts")
  const hostExtensions = source("../../../host/renderer/src/extension_workspace.owner.ts")
  const hostPanel = source("../../../host/renderer/src/extension_panel.css")
  const embedded = source("../src/panel/embedded.ts")
  const runtime = source("../src/panel/embedded.runtime.tsx")
  const layout = source("../src/panel/panel_layout.css")

  expect(preload).toContain('<section id="hh-extension-view" class="host-contributed-view" hidden></section>')
  expect(preload).toContain("createViewContributionOwner({ language: languageOwner })")
  expect(preload).toContain("createExtensionWorkspace(")
  expect(hostExtensions).toContain("contributions.mount(id, opened.assetUrl, opened.script, opened.style,")
  expect(hostExtensions).toContain("entries.find(entry => entry.id === id)?.overview)")
  expect(hostViews).toContain("mount({ runtimeId, slotIds: { ...slotIds }, assetBase, publishOverview })")
  expect(hostViews).toContain("const spec = overviewSpec")
  expect(hostViews).toContain("live = false")
  expect(hostViews).toContain("registered = { id: extensionId, dispose, switchLifecycle, language }")
    expect(hostViews).toContain("const park = (): boolean =>")
    expect(hostViews).toContain("const restore = (id: string, placeholder: HTMLElement)")
  expect(hostViews).toContain("previous?.dispose()")
  expect(hostPanel).toContain(".host-contributed-view")
  expect(preload).not.toContain('id="hh-panel-shell"')

  for (const [id, view] of [
    ["hh-panel-heading", "github.toolbar"],
    ["hh-panel-summary", "github.summary"],
    ["hh-panel-diff", "github.diff"],
    ["hh-panel-tree", "github.explorer"],
  ]) {
    expect(embedded).toContain(`id="${id}"`)
    expect(embedded).toContain(`data-view-id="${view}"`)
  }
  for (const name of ["git-shell", "github-body", "git-diff", "git-tree"]) {
    expect(embedded).toContain(`class="${name}"`)
  }
  expect(embedded).toContain('id="hh-panel-divider"')
  expect(embedded).toContain('id="hh-panel-react-root"')
  expect(embedded).toContain('viewIds: ["github.toolbar", "github.summary", "github.diff", "github.explorer"]')
  expect(runtime).toContain('installPanelDividerOwner()')
  expect(embedded).toContain('hostViewRegistry.register(')
  const changes = source("../src/changes/changes.css")
  expect(changes).toContain(".github-review-toolbar .github-review-pill {")
  expect(changes).toContain(".github-review-toolbar .github-review-pill:hover { background: #333; }")
  expect(layout).toMatch(/#hh-panel-heading\s*>\s*\.github-review-toolbar\s*\{[^}]*height:\s*55px;/)
  expect(layout).toMatch(/#hh-panel-heading\s*\{[^}]*height:\s*55px;/)
  expect(layout).toMatch(/#hh-panel-main\s*\{[^}]*border-top:\s*1px solid #252525;/)
})

test("Git diff/tree splitters show a line without a grip and match Chat Workspace's idle split color", () => {
  const host = source("../../../host/renderer/src/desktop_shell.css")
  const navigation = source("../../../package/chat-ui-react/src/presentation/navigation/split_layout.css")
  const hostLine = host.match(/\.hh-right-panel-split-line\s*\{([^}]*)\}/)?.[1] ?? ""
  const navigationLine = navigation.match(/\.hh-navigation-split-line\s*\{([^}]*)\}/)?.[1] ?? ""
  for (const line of [hostLine, navigationLine]) {
    expect(line).toContain("background:#242424")
    expect(line).toContain("width:1px")
  }
  expect(host).toMatch(/\.hh-right-panel-split\s*\{[^}]*width:12px;/)
  expect(navigation).toMatch(/\.hh-navigation-split\s*\{[^}]*width:12px;/)
  for (const [file, selector] of [
    ["../src/panel/panel_layout.css", "#hh-panel-divider"],
    ["../src/split_layout.css", ".github-split-bar"],
  ]) {
    const css = source(file)
    expect(css).toContain(`${selector}::before {`)
    expect(css).not.toContain(`${selector}::after {`)
    expect(css).toContain(`${selector}:is(:hover,:focus-visible,:active)::before {`)
    const line = css.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "::before \\{([^}]*)\\}"))?.[1] ?? ""
    expect(line).toContain("width: 1px")
    expect(line).toContain("background: #242424")
    expect(line).toContain("pointer-events: none")
    expect(css).toMatch(/width:\s*12px;/)
    expect(css).toMatch(/width:\s*2px;\s*background:\s*#383838;/)
  }
})
