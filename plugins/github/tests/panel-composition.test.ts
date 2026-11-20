import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const source = (relative: string): string =>
  readFileSync(new URL(relative, import.meta.url), "utf8")

test("one Public GitPanel composes standalone and embedded runtime without leaf-to-Public imports", () => {
  const owner = source("../src/panel/panel_view.public.tsx")
  const standalone = source("../src/panel/main.tsx")
  const embedded = source("../src/panel/embedded.runtime.tsx")
  const build = source("../scripts/build.ts")

  expect(owner.match(/export function GitPanel\(/g)).toHaveLength(1)
  expect(standalone).not.toContain('from "./panel_view.public.js"')
  expect(embedded).not.toContain('from "./panel_view.public.js"')
  expect(standalone).toContain("mountStandaloneGitPanel(GitPanel:")
  expect(embedded).toContain("registerEmbeddedGitRuntime(GitPanel:")
  expect(owner).toContain("await mountStandaloneGitPanel(ComposedGitPanel)")
  expect(owner).toContain("registerEmbeddedGitRuntime(ComposedGitPanel)")
  expect(build).toContain('stdin: panelEntry("panel")')
  expect(build).toContain('stdin: panelEntry("embedded.runtime")')
  expect(build).toContain('entryNames: "embedded.runtime"')
  expect(build).toContain("Git detail/diff modules must be code-split and lazily loaded")
  expect(owner).toContain("void loadChanges()")
  expect(build).toContain('import("./review.public.tsx")')
})

test("launch adapters retain readiness, controlled teardown and standalone-only styles", () => {
  const standalone = source("../src/panel/main.tsx")
  const styles = source("../src/panel/standalone-shell.css")
  const embedded = source("../src/panel/embedded.runtime.tsx")
  const boot = source("../src/panel/embedded.ts")

  expect(standalone).toContain("await window.pluginPanel.shellReady()")
  expect(standalone).toContain("window.pluginPanel.ready()")
  expect(standalone).toContain("window.pluginPanel.setLayoutMode(mode)")
  expect(styles).toContain("body.github-panel-standalone")
  expect(styles).not.toContain("html, body, #root")
  expect(embedded).toContain("installPanelDividerOwner()")
  expect(embedded).toContain("flushSync(() => root.render(")
  expect(embedded).toContain("root.unmount()")
  expect(embedded).toContain("disposeDivider()")
  expect(boot).toContain("firstFrame = requestAnimationFrame(() =>")
  expect(boot).toContain("secondFrame = requestAnimationFrame(load)")
  expect(boot).toContain("disposeUi?.()")
})
