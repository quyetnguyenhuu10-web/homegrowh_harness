import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8")

test("Host owns generic panel allocation; embedded plugins own navigation and Git frames", () => {
  const host = source("../../../host/desktop/src/desktop_preload.public.ts")
  const owner = source("../../../host/desktop/src/host_panel_layout.owner.ts")
  const divider = source("../../../package/chat-workspace/src/presentation/navigation/navigation_splitter.ts")
  const css = source("../../../host/desktop/src/desktop_shell.css")
  const chat = source("../../../package/chat-workspace/src/presentation/navigation/split_layout.public.tsx")
  expect(host).toContain('id="hh-host-panel"')
  expect(host).toContain('class="hh-right-panel-split"')
  expect(host.indexOf('id="hh-host-panel-split"')).toBeGreaterThan(host.indexOf('id="hh-extension-rail"'))
  expect(owner).toContain("hh.ui.rightPanel.width")
  expect(owner).not.toContain("sendBounds")
  expect(divider).toContain('".hh-navigation-split"')
  expect(host).not.toContain('id="hh-panel-shell"')
  expect(css).toContain('#hh-host-panel[data-panel-phase="closed"] + .hh-right-panel-split')
  expect(css).toContain('right:var(--hh-right-panel-visible-width,0px)')
  expect(css).toContain("--hh-right-panel-visible-width")
  expect(css).toContain("top:53px")
  expect(css).toContain("bottom:0")
  expect(chat).not.toContain("ResizeObserver")
  expect(chat).toContain("installConversationSplitter")
  expect(chat).not.toContain("getBoundingClientRect")
})

test("Host allocates the right column without styling Chat Workspace internals", () => {
  const css = source("../../../host/desktop/src/desktop_shell.css")
  expect(css).toContain("--hh-right-panel-visible-width")
  expect(css).not.toContain(".chat-transcript-region")
  expect(css).not.toContain("hh-navigation-split")
  expect(css).toContain("#101010")
})
