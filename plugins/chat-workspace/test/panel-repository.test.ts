import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "../../..")
const backend = readFileSync(resolve(root, "package/chat-workspace/src/backend/host.public.ts"), "utf8")
const main = readFileSync(resolve(root, "host/desktop/src/desktop_host.public.ts"), "utf8")
const panels = readFileSync(resolve(root, "host/desktop/src/desktop_host.panel_lifecycle.support_public.ts"), "utf8")
const transport = readFileSync(resolve(root, "package/chat-workspace/src/ui/transport.ts"), "utf8")
const preload = readFileSync(resolve(root, "host/desktop/src/desktop_preload.public.ts"), "utf8")

test("Chat Workspace reports repository identity; Host owns declarative extension lifecycle", () => {
  expect(backend).toContain('request.method === "panel_context"')
  for (const legacy of ["panel_open", "panel_close", "panel_call"])
    expect(backend).not.toContain(legacy)
  expect(panels).toContain(".requireInstalled(extensionId)")
  expect(panels).toContain("resolveExtension(spec)")
  expect(main).toContain("createDesktopPanelLifecycle(")
  expect(main).not.toContain("request.panelId")
  expect(main).not.toContain("plugins/github")
  expect(preload).toContain("createExtensionWorkspace(")
  expect(preload).not.toContain("installPanelDividerOwner")
})

test("Extension commands use Host IPC; conversation stream still bypasses Host", () => {
  expect(transport).toContain('fetch(new URL("api", base)')
  expect(transport).toContain('new EventSource(new URL("events", base))')
  expect(transport).not.toContain("panelRequest")
  expect(preload).toContain('ipcRenderer.invoke("desktop:extension-command", request)')
})
