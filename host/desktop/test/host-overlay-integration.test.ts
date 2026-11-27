import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
const testViewProtocol = { error, object, normalizeError: normalize_error }
const testNotifications = (content: HTMLElement, copyRaw: (raw: string) => Promise<void>) =>
  createExtensionNotifications(content, copyRaw, { isError: is_hh_error,
    normalizeError: (cause, operation) => normalize_error(cause, { source: "desktop", operation }) })
import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { createHostOverlayStack, HOST_OVERLAY_LAYER } from "../../renderer/src/host_overlay_stack.owner.js"
import { createOverviewPanel } from "../../renderer/src/overview_panel.owner.js"
import { createViewContributionOwner } from "../../renderer/src/view_contributions.owner.js"
import { createHostLanguageOwner } from "../../renderer/src/language_owner.js"
import { createExtensionTabs } from "../../renderer/src/extension_tabs.owner.js"
import { createExtensionNotifications } from "../../renderer/src/extension_notifications.owner.js"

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
    tabs.update([{id:"browser",title:"Browser",icon:"http://127.0.0.1:4567/icon.svg"}])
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
