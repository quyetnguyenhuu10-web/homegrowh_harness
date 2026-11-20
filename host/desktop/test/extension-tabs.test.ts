import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Window } from "happy-dom"
import { createExtensionTabs } from "../src/extension_tabs.owner.js"
import { installRightPanelHeaderToggle } from "../src/right_panel_header.owner.js"
import type { ExtensionEntry } from "../src/extension_catalog.owner.js"

test("Host tabs navigate installed extensions, expose a New tab directory, and keep distinct tab identities", () => {
  const win = new Window()
  const original = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><header><div id="hh-extension-tabs"></div></header>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const calls: string[] = []
    let tabs!: ReturnType<typeof createExtensionTabs>
    const select = (id: string | null) => tabs.select(id)
    tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: id => { calls.push(id); select(id) },
      home: () => { calls.push("home"); select(null) },
      refresh: () => { calls.push("refresh") },
      close: id => { calls.push("close:" + id) },
    })
    tabs.update([
      { id: "github", name: "Git View", description: "Diff", icon: "git",
        view: "right.panel", installed: true, overview: { label: "Changes" } },
      { id: "terminal", name: "Terminal", description: "Shell", icon: "terminal",
        view: "right.panel", installed: true },
      { id: "missing", name: "Missing", description: "", icon: "missing",
        view: "right.panel", installed: false },
    ] as ExtensionEntry[])
    expect(document.querySelectorAll(".hh-extension-home-entry")).toHaveLength(3)
    expect(document.querySelector(".hh-extension-home-entry")?.textContent).toBe("Changes")
    expect(document.querySelector('.hh-extension-home-entry[data-extension-id="extensions"]')?.textContent).toBe("Extensions")
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(1)
    expect(document.querySelector(".hh-extension-tab-select > svg")?.childElementCount).toBe(4)
    expect(document.getElementById("hh-extension-home")?.textContent).not.toContain("Tools")
    document.querySelector<HTMLButtonElement>('.hh-extension-home-entry[data-extension-id="github"]')!.click()
    expect(calls).toEqual(["github"])
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(1)
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toBe("Git View")
    expect(document.querySelector(".hh-extension-tab")?.textContent).not.toContain("New tab")
    document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
    expect(calls.at(-1)).toBe("home")
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(2)
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toBe("New tab")
    document.querySelector<HTMLButtonElement>('.hh-extension-home-entry[data-extension-id="terminal"]')!.click()
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(2)
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toBe("Terminal")
    document.querySelector<HTMLButtonElement>('.hh-extension-tab[data-active="true"] .hh-extension-tab-close')!.click()
    expect(calls).toContain("close:terminal")
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(1)
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toBe("Git View")
    document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
    document.querySelector<HTMLButtonElement>('.hh-extension-home-entry[data-extension-id="extensions"]')!.click()
    expect(calls.at(-1)).toBe("extensions")
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(2)
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toBe("Extensions")
    document.querySelector<HTMLButtonElement>('.hh-extension-tab[data-active="true"] .hh-extension-tab-close')!.click()
    expect(calls).not.toContain("close:extensions")
    expect(document.querySelector(".hh-extension-search-button")).toBeNull()
    expect(document.querySelector(".hh-extension-search-settings")).toBeNull()
    expect(document.querySelector(".hh-extension-searchbar")?.children).toHaveLength(2)
    const chrome = readFileSync(new URL("../src/extension_tabs.css", import.meta.url), "utf8")
    expect(chrome).toMatch(/\.hh-extension-navigation\s*\{[^}]*height:34px/)
    expect(chrome).toMatch(/#hh-host-panel \.hh-extension-nav-button\s*\{[^}]*width:28px; height:28px/)
    expect(chrome).toMatch(/#hh-host-panel \.hh-extension-searchbar input\s*\{[^}]*height:34px/)
    for (const icon of document.querySelectorAll(".hh-extension-nav-button svg")) {
      expect(icon.getAttribute("width")).toBe("16")
      expect(icon.getAttribute("height")).toBe("16")
    }
    document.querySelector<HTMLButtonElement>(".hh-extension-nav-button:last-child")!.click()
    expect(calls.at(-1)).toBe("refresh")
    tabs.update([{ id: "terminal", name: "Terminal", description: "", icon: "terminal",
      view: "right.panel", installed: true }] as ExtensionEntry[])
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(1)
    expect(document.querySelector(".hh-extension-tab")?.textContent).toContain("New tab")
    document.querySelector<HTMLButtonElement>(".hh-extension-tab-close")!.click()
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(1)
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toBe("New tab")
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: original })
    void win.happyDOM.close()
  }
})

test("Overview activation preserves the current Host tab and reopening returns to the last selected tab", () => {
  const win = new Window()
  const original = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const opened: string[] = []
    const closed: string[] = []
    let tabs!: ReturnType<typeof createExtensionTabs>
    tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: id => { opened.push(id); tabs.select(id) },
      home: () => { opened.push("home"); tabs.select(null) },
      refresh: () => undefined,
      close: id => { closed.push(id) },
      searchSubmit: () => undefined,
      searchActivate: () => undefined,
      searchClose: () => undefined,
    })
    tabs.update(["alpha", "beta"].map(id => ({
      id, name: id.toUpperCase(), description: id, icon: "git", installed: true,
      view: "right.panel",
    })) as ExtensionEntry[])
    const all = () => [...document.querySelectorAll<HTMLElement>(".hh-extension-tab")]
    const selected = () => document.querySelector<HTMLElement>('.hh-extension-tab[data-active="true"]')!
    tabs.select("alpha")
    const alphaKey = selected().dataset.tabKey
    // Overview's external activation must never mutate the alpha tab.
    tabs.select("beta")
    expect(all()).toHaveLength(2)
    expect(all().find(tab => tab.dataset.tabKey === alphaKey)?.textContent).toContain("ALPHA")
    const betaKey = selected().dataset.tabKey
    expect(selected().textContent).toContain("BETA")
    // Chat Workspace may rename an extension conversation while that vendor
    // tab is inactive. Route the trusted vendor-title publication to its
    // matching Host tab, never to the currently active other extension.
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "alpha", title: "Tên hội thoại Alpha",
    } }))
    expect(all().find(tab => tab.dataset.tabKey === alphaKey)?.textContent)
      .toContain("Tên hội thoại Alpha")
    expect(selected().textContent).toContain("BETA")
    tabs.reopen()
    expect(opened.at(-1)).toBe("beta")
    expect(selected().dataset.tabKey).toBe(betaKey)
    expect(all()).toHaveLength(2)
    tabs.select("alpha")
    expect(selected().dataset.tabKey).toBe(alphaKey)
    expect(selected().textContent).toContain("Tên hội thoại Alpha")
    expect(all()).toHaveLength(2)
    tabs.reopen()
    expect(opened.at(-1)).toBe("alpha")
    expect(selected().dataset.tabKey).toBe(alphaKey)
    expect(closed).toEqual([])
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: original })
    void win.happyDOM.close()
  }
})

test("independent registration permits multiple keyed Open File tabs and X closes only one page", () => {
  const win = new Window()
  const previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const pages: string[] = []
    const closed: string[] = []
    let tabs!: ReturnType<typeof createExtensionTabs>
    tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: id => { tabs.select(id) },
      home: () => { tabs.select(null) },
      refresh: () => {},
      close: id => { closed.push(id) },
      searchSubmit: () => {},
      searchActivate: (id, key) => { pages.push("activate:" + id + ":" + key) },
      searchClose: (id, key) => { pages.push("close:" + id + ":" + key) },
      tabModeOf: id => id === "open-file" ? "independent" : undefined,
    })
    tabs.update([{ id: "open-file", name: "Open File", description: "files", icon: "file",
      installed: true, view: "right.panel", tabMode: "independent", switchLifecycle: "dispose" }] as ExtensionEntry[])
    tabs.select("open-file")
    const first = document.querySelector<HTMLElement>('.hh-extension-tab[data-active="true"]')!.dataset.tabKey!
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "open-file", tabKey: Number(first), title: "a.ts",
    } }))
    document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
    document.querySelector<HTMLButtonElement>('.hh-extension-home-entry[data-extension-id="open-file"]')!.click()
    const second = document.querySelector<HTMLElement>('.hh-extension-tab[data-active="true"]')!.dataset.tabKey!
    expect(second).not.toBe(first)
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(2)
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "open-file", tabKey: Number(second), title: "b.ts",
    } }))
    expect([...document.querySelectorAll(".hh-extension-tab")].map(node =>
      node.querySelector(".hh-extension-tab-title-text")?.textContent)).toEqual(["a.ts", "b.ts"])
    document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${first}"] .hh-extension-tab-select`)!.click()
    expect(pages.at(-1)).toBe("activate:open-file:" + first)
    document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${first}"] .hh-extension-tab-close`)!.click()
    expect(pages).toContain("close:open-file:" + first)
    expect(closed).toEqual([])
    expect(document.querySelector(".hh-extension-tab-title-text")?.textContent).toBe("b.ts")
    document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${second}"] .hh-extension-tab-close`)!.click()
    expect(pages).toContain("close:open-file:" + second)
    expect(closed).toEqual(["open-file"])
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    void win.happyDOM.close()
  }
})

test("Overview opens a fresh independent page without blanking or replacing the active tab", () => {
  const win = new Window()
  const previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const activations: string[] = []
    const closed: string[] = []
    let tabs!: ReturnType<typeof createExtensionTabs>
    tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: id => { tabs.select(id) },
      home: () => { tabs.select(null) },
      refresh: () => undefined,
      close: id => { closed.push(id) },
      searchSubmit: () => undefined,
      searchActivate: (id, key) => { activations.push(id + ":" + key) },
      searchClose: (id, key) => { closed.push(id + ":" + key) },
      tabModeOf: id => id === "alpha" ? "independent" : undefined,
    })
    tabs.update([{ id: "alpha", name: "Alpha", description: "", icon: "file",
      installed: true, view: "right.panel", tabMode: "independent", switchLifecycle: "dispose" }] as ExtensionEntry[])
    expect(tabs.openNewPage("alpha")).toBe(true)
    const first = document.querySelector<HTMLElement>('.hh-extension-tab[data-active="true"]')!.dataset.tabKey!
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "alpha", tabKey: Number(first), title: "first.ts",
    } }))
    // A second Overview action while viewing the same extension is a new
    // tab activation, not a toggle and not a replacement of first.ts.
    expect(tabs.openNewPage("alpha")).toBe(true)
    const second = document.querySelector<HTMLElement>('.hh-extension-tab[data-active="true"]')!.dataset.tabKey!
    expect(second).not.toBe(first)
    expect(document.querySelectorAll(".hh-extension-tab")).toHaveLength(2)
    expect(document.querySelector<HTMLElement>(`.hh-extension-tab[data-tab-key="${first}"]`)?.textContent)
      .toContain("first.ts")
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "alpha", tabKey: Number(second), title: "second.ts",
    } }))
    expect(document.querySelector<HTMLElement>(`.hh-extension-tab[data-tab-key="${second}"]`)?.textContent)
      .toContain("second.ts")
    expect(activations).toEqual(["alpha:" + first, "alpha:" + second])
    expect(closed).toEqual([])
    document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${first}"] .hh-extension-tab-select`)!.click()
    expect(activations.at(-1)).toBe("alpha:" + first)
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toContain("first.ts")
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    void win.happyDOM.close()
  }
})

test("Host retains the URL of a normal Browser tab for remount recovery, with X as the only close", () => {
  const win = new Window()
  const previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const activated: Array<{ key: number; url?: string }> = []
    const closed: number[] = []
    const disposed: string[] = []
    const tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: () => {},
      home: () => {},
      refresh: () => {},
      close: id => { disposed.push(id) },
      searchSubmit: () => {},
      searchActivate: (_id, key, url) => { activated.push({ key, url }) },
      searchClose: (_id, key) => { closed.push(key) },
      lifecycleOf: () => "dispose",
    })
    tabs.update([{ id: "browser", name: "Browser", description: "Web", icon: "browser",
      installed: true, view: "right.panel", capability: "panel.browser", switchLifecycle: "dispose" },
    { id: "other", name: "Other", description: "", icon: "git",
      installed: true, view: "right.panel" }] as ExtensionEntry[])
    tabs.select("browser")
    const key = Number(document.querySelector<HTMLElement>(".hh-extension-tab[data-active='true']")!.dataset.tabKey)
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "browser", tabKey: key, title: "Video YouTube",
      faviconUrl: "https://www.youtube.com/favicon.ico",
      url: "https://www.youtube.com/watch?v=abc",
    } }))
    expect(tabs.activeBrowserPage("browser")).toEqual({
      key, url: "https://www.youtube.com/watch?v=abc",
    })
    tabs.reopen()
    expect(activated.at(-1)).toEqual({ key, url: "https://www.youtube.com/watch?v=abc" })
    tabs.select("other")
    const browserTab = document.querySelector<HTMLButtonElement>(
      `.hh-extension-tab[data-tab-key="${key}"] .hh-extension-tab-select`)!
    browserTab.click()
    expect(activated.at(-1)).toEqual({ key, url: "https://www.youtube.com/watch?v=abc" })
    const activationCount = activated.length
    document.querySelector<HTMLButtonElement>(
      `.hh-extension-tab[data-tab-key="${key}"] .hh-extension-tab-select`)!.click()
    expect(activated).toHaveLength(activationCount)
    expect(closed).toEqual([])
    document.querySelector<HTMLButtonElement>(
      `.hh-extension-tab[data-tab-key="${key}"] .hh-extension-tab-close`)!.click()
    expect(closed).toEqual([key])
    expect(disposed).toEqual(["browser"])
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    void win.happyDOM.close()
  }
})

test("Browser uninstall erases its Host tab URL/title and reinstall starts empty", () => {
  const win = new Window()
  const previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: () => {}, home: () => {}, refresh: () => {}, close: () => {},
      searchSubmit: () => {}, searchActivate: () => {}, searchClose: () => {},
    })
    const browser = (installed: boolean): ExtensionEntry[] => [{
      id: "browser", name: "Browser", description: "Web", icon: "browser",
      view: "right.panel", capability: "panel.browser", installed,
      switchLifecycle: "dispose",
    }] as ExtensionEntry[]
    tabs.update(browser(false))
    expect(document.querySelectorAll(".hh-extension-home-entry")).toHaveLength(1) // Extensions store only.
    tabs.update(browser(true))
    expect(document.querySelectorAll(".hh-extension-home-entry")).toHaveLength(2)
    tabs.select("browser")
    const key = tabs.activeBrowserPage("browser")!.key
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "browser", tabKey: key, title: "Old YouTube",
      faviconUrl: "https://www.youtube.com/favicon.ico",
      url: "https://www.youtube.com/watch?v=old",
    } }))
    expect(tabs.activeBrowserPage("browser")!.url).toBe("https://www.youtube.com/watch?v=old")
    tabs.update(browser(false))
    expect(tabs.activeBrowserPage("browser")).toBeNull()
    expect(document.querySelector(".hh-extension-tab")?.textContent).toContain("New tab")
    tabs.update(browser(true))
    tabs.select("browser")
    expect(tabs.activeBrowserPage("browser")!.url).toBeUndefined()
    expect(document.querySelector(".hh-extension-tab")?.textContent).toContain("Tab mới")
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    void win.happyDOM.close()
  }
})

test("One Host tab owner enforces retain/dispose for all ordinary and search tabs exclusively on X", () => {
  for (const mode of ["dispose", "retain"] as const) {
    const win = new Window()
    const previous = globalThis.document
    Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
    try {
      document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
        '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
      const calls: string[] = []
      const tabs = createExtensionTabs({
        icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
        open: id => { calls.push("open:" + id) },
        home: () => { calls.push("home") },
        refresh: () => undefined,
        close: id => { calls.push("dispose:" + id) },
        searchSubmit: (id, key) => { calls.push("create:" + id + ":" + key) },
        searchActivate: (id, key) => { calls.push("activate:" + id + ":" + key) },
        searchClose: (id, key) => { calls.push("dispose-page:" + id + ":" + key) },
        lifecycleOf: id => id === "browser" ? mode : undefined,
      })
      tabs.update([{ id: "browser", name: "Browser", description: "Web", icon: "browser",
        installed: true, searchFallback: true, view: "right.panel", switchLifecycle: mode },
      { id: "other", name: "Other", description: "", icon: "git",
        installed: true, view: "right.panel", switchLifecycle: mode }] as ExtensionEntry[])
      const input = document.querySelector<HTMLInputElement>(".hh-extension-searchbar input")!
      const search = (query: string) => {
        input.value = query
        input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        return document.querySelector<HTMLElement>('.hh-extension-tab[data-active="true"]')!.dataset.tabKey!
      }
      const first = search("alpha")
      document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
      const second = search("beta")
      document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${first}"] .hh-extension-tab-select`)!.click()
      document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${second}"] .hh-extension-tab-select`)!.click()
      tabs.reopen()
      // Navigation alone cannot delete any guest or extension.
      expect(calls.filter(call => call.startsWith("dispose"))).toEqual([])
      document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${first}"] .hh-extension-tab-close`)!.click()
      expect(calls.filter(call => call.startsWith("dispose"))).toEqual(
        mode === "dispose" ? ["dispose-page:browser:" + first] : [])
      document.querySelector<HTMLButtonElement>(`.hh-extension-tab[data-tab-key="${second}"] .hh-extension-tab-close`)!.click()
      expect(calls.filter(call => call.startsWith("dispose"))).toEqual(mode === "dispose"
        ? ["dispose-page:browser:" + first, "dispose-page:browser:" + second, "dispose:browser"] : [])
      tabs.select("other")
      document.querySelector<HTMLButtonElement>('.hh-extension-tab[data-active="true"] .hh-extension-tab-close')!.click()
      expect(calls.filter(call => call === "dispose:other")).toHaveLength(mode === "dispose" ? 1 : 0)
      tabs.dispose()
    } finally {
      Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
      void win.happyDOM.close()
    }
  }
})

test("Host owns one fixed Right Panel action outside its collapsible panel and ChatContainer", () => {
  const source = readFileSync(new URL("../src/desktop_preload.public.ts", import.meta.url), "utf8")
  const panel = readFileSync(new URL("../src/extension_panel.css", import.meta.url), "utf8")
  const chrome = readFileSync(new URL("../src/extension_tabs.css", import.meta.url), "utf8")
  const host = readFileSync(new URL("../src/desktop_shell.css", import.meta.url), "utf8")
  expect(source).toContain('id="hh-extension-tabs"')
  expect(source).toContain('id="hh-host-right-toggle"')
  expect(source).toMatch(/<div class="hh-right-panel-split"[\s\S]*?<\/div>\s*<button id="hh-host-right-toggle"/)
  const toggle = readFileSync(new URL("../src/right_panel_header.owner.ts", import.meta.url), "utf8")
  expect(source).toContain('installRightPanelHeaderToggle')
  expect(toggle).toContain("hh:host-right-panel-toggle")
  expect(toggle).not.toContain("original.click()")
  expect(panel).toContain('display:none !important')
  expect(chrome).toContain(".hh-right-panel-header")
  expect(chrome).toMatch(/\.hh-right-panel-header[\s\S]*?background:var\(--md-conversation-bg,#101010\)/)
  expect(chrome).toMatch(/\.extension-home\s*\{[^}]*background:var\(--md-conversation-bg,#101010\)/)
  expect(chrome).toMatch(/\.hh-extension-home-entry\s*\{[^}]*background:#292929/)
  expect(chrome).toContain('.hh-extension-home-entry:hover { background:#383838; }')
  const catalog = readFileSync(new URL("../src/extension_workspace.css", import.meta.url), "utf8")
  expect(catalog).toMatch(/#hh-extension-catalog \.extension-entry\s*\{[^}]*background: transparent/)
  expect(catalog).toMatch(/#hh-extension-catalog \.extension-entry:hover:not\(:has\(\.extension-install-button:hover\)\)\s*\{ background: transparent; \}/)
  expect(chrome).not.toContain("#171717")
  // Tabs divide the available strip equally up to 156px, shrink no further
  // than 122px, and fade/scroll only their clipped labels.
  expect(chrome).toMatch(/\.hh-extension-tabs\s*\{[^}]*overflow-x:auto/)
  expect(chrome).toMatch(/#hh-host-panel \.hh-extension-tab\s*\{[^}]*flex:1 1 156px; width:156px; min-width:122px; max-width:156px/)
  expect(chrome).toContain(".hh-extension-tab-title.is-overflowing")
  expect(chrome).toContain("hh-extension-tab-title-reveal")
  expect(chrome).toContain("calc(100% - 18px)")
  const tabs = readFileSync(new URL("../src/extension_tabs.owner.ts", import.meta.url), "utf8")
  expect(tabs).toContain("TAB_TITLE_SPEED_PX_PER_SECOND = 36")
  expect(tabs).toContain("text.scrollWidth - viewport.clientWidth")
  expect(tabs).toContain('new ResizeObserver(syncTitleOverflow)')
  expect(host).toContain("#hh-host-shell > #hh-host-right-toggle")
  expect(chrome).toContain("#hh-host-shell > .hh-right-panel-toggle")
  expect(host).not.toContain(".chat-header__right-panel:not(.hh-overview-toggle)")
  expect(host).toContain("width:100%;")
  const chat = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/container.public.tsx", import.meta.url), "utf8")
  expect(chat).not.toContain('className="chat-header__right-panel"')
  expect(chat).toContain("<ChatConversationHeader")
  const sdkHeader = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/header.public.tsx", import.meta.url), "utf8")
  expect(sdkHeader).toContain('id="hh-host-overview-anchor"')
})

test("Host Right Panel button never delegates to a ChatContainer button; emits open/close intent from panel state", () => {
  const win = new Window()
  const originalDocument = globalThis.document, originalWindow = globalThis.window
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  Object.defineProperty(globalThis, "window", { configurable: true, value: win })
  try {
    document.body.innerHTML = '<div id="hh-host-shell">' +
      '<div id="hh-host-workspace"><header class="chat-header"></header></div>' +
      '<div id="hh-host-panel" data-shell-open="false"></div>' +
      '<button id="hh-host-right-toggle"></button></div>'
    const host = document.getElementById("hh-host-right-toggle") as HTMLButtonElement
    const panel = document.getElementById("hh-host-panel")!
    const committed: boolean[] = []
    const detach = installRightPanelHeaderToggle(host, state => {
      const open = state.panel !== "closed" || state.rail
      panel.dataset.shellOpen = String(open)
      host.setAttribute("aria-pressed", String(open))
      committed.push(open)
    })
    expect(host.querySelector("svg")).not.toBeNull()
    const svg = host.querySelector("svg")
    const events: boolean[] = []
    window.addEventListener("hh:host-right-panel-toggle", event =>
      events.push((event as CustomEvent<{ open: boolean }>).detail.open))
    for (const open of [true, false, true, false]) {
      panel.dataset.shellOpen = String(!open)
      host.click()
      expect(events.at(-1)).toBe(open)
      expect(host.parentElement?.id).toBe("hh-host-shell")
      expect(host.querySelector("svg")).toBe(svg)
    }
    expect(events).toEqual([true, false, true, false])
    // React is deliberately not a synchronous participant in this test.
    // Every Host click must still alternate correctly inside one event turn.
    for (let index = 0; index < 120; index++) host.click()
    expect(events.slice(4)).toEqual(Array.from({ length: 120 }, (_, index) => index % 2 === 0))
    expect(committed).toEqual(events)
    expect(panel.dataset.shellOpen).toBe("false")
    host.click()
    expect(panel.dataset.shellOpen).toBe("true")
    expect(events.at(-1)).toBe(true)
    detach()
    host.click()
    expect(events).toHaveLength(125)
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument })
    Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow })
    void win.happyDOM.close()
  }
})
