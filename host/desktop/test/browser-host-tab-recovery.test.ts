import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Window } from "happy-dom"
import { createExtensionTabs } from "../src/extension_tabs.owner.js"
import type { ExtensionEntry } from "../src/extension_catalog.owner.js"

test("YouTube Browser tab remains the same webview across Host tab switches and restores after remount", () => {
  const win = new Window()
  const originalDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const doc = win.document
    doc.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const specs: Array<{ mount(context: { runtimeId: string }): () => void }> = []
    ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
      register: (spec: typeof specs[number]) => specs.push(spec),
    }
    const source = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts", import.meta.url), "utf8")
    new Function("window", "document", new Bun.Transpiler({ loader: "ts", target: "browser" })
      .transformSync(source))(win, doc)
    let dispose = specs[0]!.mount({ runtimeId: "hh-extension-view" })
    const send = (tabKey: number, action: string, query?: string) => win.dispatchEvent(
      new win.CustomEvent("hh:extension-tab-command", { detail: {
        extensionId: "browser", tabKey, action, ...(query ? { query } : {}),
      } }))
    let tabs!: ReturnType<typeof createExtensionTabs>
    const open = (id: string) => {
      tabs.select(id)
      if (id === "browser") {
        const page = tabs.activeBrowserPage("browser")!
        send(page.key, "activate", page.url)
      }
    }
    tabs = createExtensionTabs({
      icon: () => doc.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open, home: () => tabs.select(null), refresh: () => {},
      close: () => {},
      searchSubmit: (id, key, query) => { open(id); send(key, "open", query) },
      searchActivate: (id, key, url) => { open(id); send(key, "activate", url) },
      searchClose: (_id, key) => send(key, "close"),
      lifecycleOf: () => "dispose",
    })
    tabs.update([
      { id: "browser", name: "Browser", description: "", icon: "browser", installed: true,
        view: "right.panel", capability: "panel.browser", switchLifecycle: "dispose" },
      { id: "github", name: "Git View", description: "", icon: "git", installed: true,
        view: "right.panel", switchLifecycle: "dispose" },
    ] as ExtensionEntry[])
    try {
      // A regular Browser tab is opened from the extension directory.
      open("browser")
      const originalKey = tabs.activeBrowserPage("browser")!.key
      const start = doc.querySelector<HTMLInputElement>(".hh-browser-start-input")!
      start.value = "https://www.youtube.com/watch?v=vid123"
      start.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }))
      const guest = doc.querySelector("webview")!
      guest.dispatchEvent(new win.Event("did-finish-load"))
      expect(tabs.activeBrowserPage("browser")).toEqual({
        key: originalKey, url: "https://www.youtube.com/watch?v=vid123",
      })
      expect(doc.querySelector<HTMLElement>(".hh-browser-loading")!.hidden).toBe(true)

      open("github")
      doc.querySelector<HTMLButtonElement>(
        `.hh-extension-tab[data-tab-key="${originalKey}"] .hh-extension-tab-select`)!.click()
      expect(doc.querySelector("webview")).toBe(guest)
      expect(doc.querySelectorAll("webview")).toHaveLength(1)
      expect(doc.querySelector<HTMLElement>(".hh-browser-loading")!.hidden).toBe(true)

      // If the view really was destroyed, Host metadata restores the correct
      // tab's URL rather than leaving a blank start screen or creating page 0.
      dispose()
      dispose = specs[0]!.mount({ runtimeId: "hh-extension-view" })
      open("github")
      doc.querySelector<HTMLButtonElement>(
        `.hh-extension-tab[data-tab-key="${originalKey}"] .hh-extension-tab-select`)!.click()
      expect(doc.querySelector("webview")?.getAttribute("src"))
        .toBe("https://www.youtube.com/watch?v=vid123")
      expect(doc.querySelector(".hh-browser-start")?.hasAttribute("hidden")).toBe(true)
      expect(doc.querySelectorAll("webview")).toHaveLength(1)
    } finally {
      tabs.dispose()
      dispose()
    }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument })
    void win.happyDOM.close()
  }
})

test("New tab > Browser binds a new tab key and never reuses an existing Browser webview", () => {
  const win = new Window()
  const originalDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const doc = win.document
    doc.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const registered: Array<{ mount(context: { runtimeId: string }): () => void }> = []
    ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
      register: (spec: typeof registered[number]) => registered.push(spec),
    }
    const source = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts", import.meta.url), "utf8")
    new Function("window", "document", new Bun.Transpiler({ loader: "ts", target: "browser" })
      .transformSync(source))(win, doc)
    const disposeBrowser = registered[0]!.mount({ runtimeId: "hh-extension-view" })
    const send = (key: number, action: string, query?: string) => win.dispatchEvent(
      new win.CustomEvent("hh:extension-tab-command", { detail: {
        extensionId: "browser", tabKey: key, action,
        ...(query === undefined ? {} : { query }),
      } }))
    const opened: number[] = []
    const closed: number[] = []
    let tabs!: ReturnType<typeof createExtensionTabs>
    tabs = createExtensionTabs({
      icon: () => doc.createElementNS("http://www.w3.org/2000/svg", "svg"),
      // Host opens the Browser contribution, then activates the page by
      // the captured tabKey rather than looking up an existing extension ID.
      open: (id, key) => {
        tabs.select(id)
        const page = tabs.activeBrowserPage(id)
        if (page?.key === key) { opened.push(key); send(key, "activate", page.url) }
      },
      home: () => tabs.select(null),
      refresh: () => {},
      close: () => {},
      searchSubmit: (_id, key, query) => send(key, "open", query),
      searchActivate: (_id, key, url) => send(key, "activate", url),
      searchClose: (_id, key) => { closed.push(key); send(key, "close") },
      lifecycleOf: () => "dispose",
    })
    tabs.update([{ id: "browser", name: "Browser", description: "Web", icon: "browser",
      view: "right.panel", capability: "panel.browser", installed: true,
      switchLifecycle: "dispose" }] as ExtensionEntry[])
    const activeKey = () => Number(doc.querySelector<HTMLElement>(
      '.hh-extension-tab[data-active="true"]')!.dataset.tabKey)
    const openBrowserFromDirectory = () => doc.querySelector<HTMLButtonElement>(
      '.hh-extension-home-entry[data-extension-id="browser"]')!.click()
    const navigate = (url: string) => {
      const input = doc.querySelector<HTMLInputElement>(".hh-browser-start-input")!
      input.value = url
      input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }))
    }
    try {
      openBrowserFromDirectory()
      const firstKey = activeKey()
      expect(opened).toEqual([firstKey])
      navigate("https://example.com/one")
      const firstGuest = doc.querySelector("webview")!
      expect(firstGuest.getAttribute("src")).toBe("https://example.com/one")

      doc.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
      const secondKey = activeKey()
      expect(secondKey).not.toBe(firstKey)
      expect(doc.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toBe("New tab")
      openBrowserFromDirectory()
      expect(activeKey()).toBe(secondKey)
      expect(opened.at(-1)).toBe(secondKey)
      expect(doc.querySelectorAll("webview")).toHaveLength(1)
      expect(doc.querySelector(".hh-browser-start")?.hasAttribute("hidden")).toBe(false)
      expect(firstGuest.closest(".hh-browser-page")?.hasAttribute("hidden")).toBe(true)
      navigate("https://example.org/two")
      const secondGuest = [...doc.querySelectorAll("webview")].find(guest => guest !== firstGuest)!
      expect(secondGuest).not.toBeUndefined()
      expect(secondGuest.getAttribute("src")).toBe("https://example.org/two")
      expect(doc.querySelectorAll("webview")).toHaveLength(2)

      doc.querySelector<HTMLButtonElement>(
        `.hh-extension-tab[data-tab-key="${firstKey}"] .hh-extension-tab-select`)!.click()
      expect(activeKey()).toBe(firstKey)
      expect(firstGuest.closest(".hh-browser-page")?.hasAttribute("hidden")).toBe(false)
      expect(secondGuest.closest(".hh-browser-page")?.hasAttribute("hidden")).toBe(true)
      doc.querySelector<HTMLButtonElement>(
        `.hh-extension-tab[data-tab-key="${secondKey}"] .hh-extension-tab-select`)!.click()
      expect(activeKey()).toBe(secondKey)
      expect(firstGuest.closest(".hh-browser-page")?.hasAttribute("hidden")).toBe(true)
      expect(secondGuest.closest(".hh-browser-page")?.hasAttribute("hidden")).toBe(false)

      doc.querySelector<HTMLButtonElement>(
        `.hh-extension-tab[data-tab-key="${secondKey}"] .hh-extension-tab-close`)!.click()
      expect(closed).toEqual([secondKey])
      expect(doc.querySelectorAll("webview")).toHaveLength(1)
      expect(doc.querySelector("webview")).toBe(firstGuest)
      expect(activeKey()).toBe(firstKey)
      expect(firstGuest.closest(".hh-browser-page")?.hasAttribute("hidden")).toBe(false)
    } finally {
      tabs.dispose()
      disposeBrowser()
    }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument })
    void win.happyDOM.close()
  }
})
