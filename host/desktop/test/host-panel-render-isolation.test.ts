import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
const testViewProtocol = { error, object, normalizeError: normalize_error }
const testNotifications = (content: HTMLElement, copyRaw: (raw: string) => Promise<void>) =>
  createExtensionNotifications(content, copyRaw, { isError: is_hh_error,
    normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }) })
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Window } from "happy-dom"
import { createOverviewPanel } from "../../renderer/src/overview_panel.owner.js"
import { createViewContributionOwner } from "../../renderer/src/view_contributions.owner.js"
import { createHostLanguageOwner } from "../../renderer/src/language_owner.js"
import { createExtensionWorkspace } from "../../renderer/src/extension_workspace.owner.js"
import { createExtensionTabs } from "../../renderer/src/extension_tabs.owner.js"
import { createExtensionNotifications } from "../../renderer/src/extension_notifications.owner.js"

test("Host-supplied panels use separate style/layout/paint boundaries, not a plugin CSS contract", () => {
  const css = readFileSync(new URL("../../renderer/src/host_panel_render_isolation.css", import.meta.url), "utf8")
  const preload = readFileSync(new URL("../../renderer/src/renderer_bootstrap.public.ts", import.meta.url), "utf8")
  expect(preload).toContain('import renderIsolationCss from "./host_panel_render_isolation.css"')
  expect(preload).toContain(' + "\\n" + renderIsolationCss')
  expect(css).toMatch(/#hh-host-shell > #hh-host-panel\s*\{\s*contain:\s*style;/)
  expect(css).toMatch(/#hh-extension-content > :is\(\.extension-catalog, \.extension-home\)\s*\{\s*contain:\s*size layout style paint;/)
  expect(css).toMatch(/#hh-host-workspace \.hh-chat-container > \.hh-overview-panel\s*\{\s*contain:\s*layout style paint;/)
  expect(css).toMatch(/#hh-host-panel \.extension-more-menu,[\s\S]*?\.hh-extension-search-history\s*\{\s*contain:\s*layout style paint;/)
  // Host render containment must not apply size/layout/paint to plugin-supplied
  // outlets, as doing so could re-anchor their position:fixed descendants.
  expect(css).not.toMatch(/^\s*[^/\n]*\.host-contributed-view\s*\{\s*contain:/m)
  expect(css).not.toMatch(/^\s*[^/\n]*\.hh-owner-page\s*\{\s*contain:/m)
})

test("Host re-renders Overview and Extension tab/catalog independently without replacing sibling DOM", async () => {
  const dom = new Window()
  const oldDocument = globalThis.document
  const oldWindow = globalThis.window
  const oldEvent=globalThis.Event, oldCustomEvent=globalThis.CustomEvent
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document })
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom })
  Object.defineProperty(globalThis,"Event",{configurable:true,value:dom.Event})
  Object.defineProperty(globalThis,"CustomEvent",{configurable:true,value:dom.CustomEvent})
  try {
    document.body.innerHTML = '<main id="hh-host-workspace"><section class="hh-chat-container">' +
      '<div id="center-messages">Transcript <input id="draft" value="not lost"></div>' +
      '<span id="overview-anchor" data-host-overview-anchor></span></section></main>' +
      '<section id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div>' +
      '<nav id="hh-extension-rail"></nav></section>'
    const central = document.getElementById("center-messages")!
    const draft = document.getElementById("draft") as HTMLInputElement
    const views = createViewContributionOwner({ protocol: testViewProtocol })
    const language = createHostLanguageOwner("vi")
    const overview = createOverviewPanel({
      views, language, error: (_operation, message) => new Error(message),
      openExtension: async () => undefined, openCatalog() {},
      report: issue => { throw issue },
    })
    const detach = overview.attach("overview-anchor")
    const nativeRequests: string[] = []
    let catalog = [
      { id: "alpha", name: "Alpha", description: "Test", version: "1",
        location: "Right Panel", icon: "package", view: "right.panel",
        capability: "panel.alpha", installed: true },
    ]
    const extension = createExtensionWorkspace({async list() {
      nativeRequests.push("list")
      return { value: catalog.map(entry=>({id:entry.id,title:entry.name,icon:"http://127.0.0.1:4567/icon.svg"})), error: null }
    },async open(){throw Error("unexpected open")},async dispose(){throw Error("unexpected dispose")}}, {...views, currentSurface:()=>undefined, surfaceOf:()=>undefined, async mount(){throw Error("unexpected mount")}, contextOf:()=>undefined,dispose(){views.clear();views.disposeRetained()}}, async () => undefined, entries => overview.setEntries(entries.map(entry=>({id:entry.id,installed:true,icon:"extension",iconUrl:entry.icon}))),
    undefined, { createTabs: createExtensionTabs, createNotifications: testNotifications,
    })
    try {
      await extension.refreshCatalog(true)
      await Promise.resolve()
      const overviewElement = document.getElementById("hh-overview-panel")!
      const right = document.getElementById("hh-host-panel")!
      const rightNodes = right.querySelectorAll(".hh-extension-tab")
      const originalCenter = central
      const originalDraft = draft
      const originalOverview = overviewElement
      draft.value = "kept across right panel update"
      const centerMarkup = central.outerHTML

      // Updating tab/extension catalog must not issue a render into the Chat
      // owner, even though both panels share one Electron document.
      catalog = [...catalog, { id: "beta", name: "Beta", description: "Second",
        version: "1", location: "Right Panel", icon: "package",
        view: "right.panel", capability: "panel.beta", installed: true }]
      await extension.refreshCatalog(true)
      extension.showCatalog()
      expect(document.getElementById("center-messages")).toBe(originalCenter)
      expect(document.getElementById("draft")).toBe(originalDraft)
      expect(draft.value).toBe("kept across right panel update")
      expect(central.outerHTML).toBe(centerMarkup)
      expect(document.getElementById("hh-overview-panel")).toBe(originalOverview)

      const rightSnapshot = right.innerHTML
      overview.setEntries([])
      language.set("en") // Independent Host panel re-render, not a tab render.
      expect(right.innerHTML).toBe(rightSnapshot)
      expect(document.querySelectorAll("#hh-host-panel .hh-extension-tab").length)
        .toBeGreaterThanOrEqual(rightNodes.length)
      expect(nativeRequests).not.toContain("close")
    } finally {
      extension.dispose(); detach(); overview.dispose()
      views.clear(); views.disposeRetained()
    }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: oldDocument })
    Object.defineProperty(globalThis, "window", { configurable: true, value: oldWindow })
    Object.defineProperty(globalThis,"Event",{configurable:true,value:oldEvent})
    Object.defineProperty(globalThis,"CustomEvent",{configurable:true,value:oldCustomEvent})
    await dom.happyDOM.close()
  }
})
