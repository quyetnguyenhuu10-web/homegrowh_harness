import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
const testViewProtocol = { error, object, normalizeError: normalize_error }
const testNotifications = (content: HTMLElement, copyRaw: (raw: string) => Promise<void>) =>
  createExtensionNotifications(content, copyRaw, { isError: is_hh_error,
    normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }) })
import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { createHostOverlayStack, HOST_OVERLAY_LAYER } from "../src/host_overlay_stack.owner.js"
import { createOverviewPanel } from "../src/overview_panel.owner.js"
import { createViewContributionOwner } from "../src/view_contributions.owner.js"
import { createHostLanguageOwner } from "../src/language_owner.js"
import { createExtensionWorkspace } from "../src/extension_workspace.owner.js"
import { createExtensionTabs, EXTENSION_STORE_ID } from "../src/extension_tabs.owner.js"
import { createExtensionNotifications } from "../src/extension_notifications.owner.js"

const escape = (win: Window) => {
  const event = new win.KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true })
  win.document.dispatchEvent(event)
  return event
}

test("Host controls Overview and Right Panel Escape priority without plugins", async () => {
  const win = new Window()
  const oldDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<main id="hh-host-workspace"><section class="hh-chat-container">' +
      '<span id="anchor" data-host-overview-anchor></span></section></main>'
    const stack = createHostOverlayStack(document)
    let rightClosed = 0
    const right = stack.register({ id: "host:right-panel", layer: HOST_OVERLAY_LAYER.rightPanel,
      onDismiss() { rightClosed++ } })
    const views = createViewContributionOwner({ protocol: testViewProtocol })
    const language = createHostLanguageOwner("vi")
    const panel = createOverviewPanel({
      views, language, error: (_operation, message) => new Error(message),
      openExtension: async () => {}, openCatalog() {}, report: reason => { throw reason },
      overlay: { stack, layer: HOST_OVERLAY_LAYER.overview },
    })
    const detach = panel.attach("anchor")
    right.activate()
    const button = document.getElementById("hh-overview-toggle") as HTMLButtonElement
    const popup = document.getElementById("hh-overview-panel")!
    button.click()
    expect(popup.hidden).toBe(false)
    expect(right.isActive()).toBe(true)
    expect(escape(win).defaultPrevented).toBe(true)
    expect(popup.hidden).toBe(true)
    expect(button.getAttribute("aria-expanded")).toBe("false")
    expect(document.activeElement).toBe(button)
    expect(right.isActive()).toBe(true)
    expect(rightClosed).toBe(0)
    expect(escape(win).defaultPrevented).toBe(true)
    expect(rightClosed).toBe(1)
    expect(right.isActive()).toBe(false)
    expect(escape(win).defaultPrevented).toBe(false)
    detach(); panel.dispose(); right.destroy(); stack.destroy()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: oldDocument })
    await win.happyDOM.close()
  }
})

test("Host-owned Extension catalog popup dismisses before parent without changing tab lifecycle", async () => {
  const win = new Window()
  const oldDocument = globalThis.document
  const oldWindow = globalThis.window
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  Object.defineProperty(globalThis, "window", { configurable: true, value: win })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div>' +
      '<nav id="hh-extension-rail"></nav></div>'
    const stack = createHostOverlayStack(document)
    let rightClosed = 0
    const right = stack.register({ id: "host:right-panel", layer: HOST_OVERLAY_LAYER.rightPanel,
      onDismiss() { rightClosed++ } })
    right.activate()
    const views = createViewContributionOwner({ protocol: testViewProtocol })
    const nativeCalls: string[] = []
    const ui = createExtensionWorkspace(async request => {
      nativeCalls.push(request.method)
      return { value: request.method === "list" ? [] : true, error: null }
    }, views, async () => {}, undefined, undefined, {
      createTabs: createExtensionTabs, createNotifications: testNotifications,
      extensionStoreId: EXTENSION_STORE_ID, overlays: stack,
      overlayLayers: { catalogMenu: HOST_OVERLAY_LAYER.catalogMenu,
        tabSearchHistory: HOST_OVERLAY_LAYER.tabSearchHistory },
    })
    await ui.refreshCatalog(true)
    ui.showCatalog(true)
    const more = document.querySelector<HTMLButtonElement>(".extension-header-more button")!
    const menu = document.querySelector<HTMLElement>(".extension-more-menu")!
    more.click()
    expect(menu.hidden).toBe(false)
    expect(more.getAttribute("aria-expanded")).toBe("true")
    expect(escape(win).defaultPrevented).toBe(true)
    expect(menu.hidden).toBe(true)
    expect(more.getAttribute("aria-expanded")).toBe("false")
    expect(right.isActive()).toBe(true)
    expect(rightClosed).toBe(0)
    more.click()
    expect(menu.hidden).toBe(false)
    right.deactivate()
    expect(menu.hidden).toBe(true)
    more.click() // A collapsed Host panel cannot expose an orphan popup.
    expect(menu.hidden).toBe(true)
    expect(escape(win).defaultPrevented).toBe(false)
    expect(nativeCalls).not.toContain("close")
    ui.dispose(); right.destroy(); stack.destroy()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: oldDocument })
    Object.defineProperty(globalThis, "window", { configurable: true, value: oldWindow })
    await win.happyDOM.close()
  }
})

test("Host search history dropdown is under the Right Panel overlay, not a plugin", async () => {
  const win = new Window()
  const oldDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const stack = createHostOverlayStack(document)
    const root = stack.register({ id: "host:right-panel", layer: HOST_OVERLAY_LAYER.rightPanel,
      onDismiss() {} })
    root.activate()
    const closed: string[] = []
    const tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open() {}, home() {}, refresh() {}, close: id => closed.push(id),
      searchSubmit() {}, searchActivate() {}, searchClose() {},
      searchHistory: { list: async () => ["robot", "PID"], remember: async () => ["robot"] },
      overlays: stack, overlayLayer: HOST_OVERLAY_LAYER.tabSearchHistory,
    })
    await Promise.resolve()
    tabs.update([{ id: "browser", name: "Browser", description: "Search", icon: "globe",
      installed: true, view: "right.panel", capability: "panel.browser", searchFallback: true }])
    const search = document.querySelector<HTMLInputElement>(".hh-extension-search-field input")!
    search.focus()
    const menu = document.querySelector<HTMLElement>(".hh-extension-search-history")!
    expect(menu.hidden).toBe(false)
    expect(escape(win).defaultPrevented).toBe(true)
    expect(menu.hidden).toBe(true)
    expect(root.isActive()).toBe(true)
    search.focus()
    search.dispatchEvent(new win.Event("focus"))
    expect(menu.hidden).toBe(false)
    root.deactivate()
    expect(menu.hidden).toBe(true)
    search.dispatchEvent(new win.Event("focus"))
    expect(menu.hidden).toBe(true)
    expect(closed).toEqual([])
    tabs.dispose(); root.destroy(); stack.destroy()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: oldDocument })
    await win.happyDOM.close()
  }
})
