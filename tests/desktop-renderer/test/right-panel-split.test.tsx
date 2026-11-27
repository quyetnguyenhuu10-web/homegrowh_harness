import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8")

test("Host owns the right panel and main Chat Workspace physical frame", () => {
  const host = source("../../../host/renderer/src/renderer_bootstrap.public.ts")
  const owner = source("../../../host/renderer/src/host_panel_layout.owner.ts")
  const divider = source("../../../host/renderer/src/workspace_frame.owner.ts")
  const css = source("../../../host/renderer/src/desktop_shell.css")
  const chat = source("../../../package/chat-ui-react/src/presentation/navigation/navigation.public.tsx")
  expect(host).toContain('id="hh-host-panel"')
  expect(host).toContain('class="hh-right-panel-split"')
  expect(host.indexOf('id="hh-host-panel-split"')).toBeGreaterThan(host.indexOf('id="hh-extension-rail"'))
  expect(owner).toContain("hh.ui.rightPanel.width")
  expect(owner).not.toContain("sendBounds")
  expect(divider).toContain("hh-host-workspace-navigation-split")
  expect(divider).toContain('hh.ui.navigation.width')
  expect(host).toContain("...WORKSPACE_FRAME_SLOTS")
  expect(host).not.toContain('id="hh-panel-shell"')
  expect(css).toContain('#hh-host-panel[data-shell-open="false"] + .hh-right-panel-split')
  expect(css).toContain('right:calc(var(--hh-right-panel-visible-width,0px) - 4px)')
  expect(css).toContain("--hh-right-panel-visible-width")
  expect(css).toContain("top:0")
  expect(css).toContain("bottom:0")
  expect(chat).not.toContain("ResizeObserver")
  expect(chat).toContain("!hostSlots && frame.current ? installConversationSplitter")
  expect(chat).not.toContain("getBoundingClientRect")
})

test("Host allocates the right column without styling Chat Workspace internals", () => {
  const css = source("../../../host/renderer/src/desktop_shell.css")
  expect(css).toContain("--hh-right-panel-visible-width")
  expect(css).not.toContain(".chat-transcript-region")
  expect(css).not.toContain("hh-navigation-split")
  expect(css).toContain("#101010")
})
