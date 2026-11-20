import { error as catalogError, object as catalogObject } from "@hh/desktop-protocol"
const testCatalogProtocol = { error: catalogError, object: catalogObject }
import { test, expect } from "bun:test"
import { Window } from "happy-dom"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createExtensionTabs } from "../src/extension_tabs.owner.js"
import { tabThrobberAngles, tabThrobberPath } from "../src/tab_throbber.owner.js"
import { createExtensionCatalog } from "../src/extension_catalog.owner.js"
import type { ExtensionEntry } from "../src/extension_catalog.owner.js"

test("installed Browser receives Host Enter search using shipped extension registration", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-host-browser-search-"))
  const win = new Window()
  const previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const catalog = await createExtensionCatalog(resolve(import.meta.dir,
      "../../../configs/extension.toml"), profile, testCatalogProtocol)
    const declaration = (await catalog.list()).find(item => item.id === "browser")!
    expect(declaration.installed).toBe(false)
    expect(declaration.searchFallback).toBe(true)
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const contributed: Array<{ mount(context: { runtimeId: string }): () => void }> = []
    ;(win as unknown as { hostViewRegistry: unknown }).hostViewRegistry = {
      register: (spec: typeof contributed[number]) => contributed.push(spec),
    }
    const browserSource = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.ts",
      import.meta.url), "utf8")
    new Function("window", "document", new Bun.Transpiler({ loader: "ts", target: "browser" })
      .transformSync(browserSource))(win, document)
    const dispose = contributed[0]!.mount({ runtimeId: "hh-extension-view" })
    let submitted = 0
    const tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: () => {}, home: () => {}, close: () => {}, refresh: () => {},
      searchSubmit: (id, key, query) => {
        submitted++
        win.dispatchEvent(new win.CustomEvent("hh:extension-tab-command", { detail: {
          extensionId: id, tabKey: key, action: "open", query,
        } }))
      },
      searchActivate: () => {}, searchClose: () => {},
    })
    try {
      tabs.update(await catalog.list())
      const input = document.querySelector<HTMLInputElement>(".hh-extension-searchbar input")!
      const enter = (query: string) => {
        input.value = query
        input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
      }
      enter("before install")
      expect(submitted).toBe(0)
      await catalog.install("browser")
      tabs.update(await catalog.list())
      enter("robot PID")
      expect(submitted).toBe(1)
      expect(document.querySelector("webview")?.getAttribute("src"))
        .toBe("https://www.google.com/search?q=robot%20PID")
    } finally {
      tabs.dispose()
      dispose()
    }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    await win.happyDOM.close()
    await rm(profile, { recursive: true, force: true })
  }
})

test("desktop image policy permits website favicons without opening remote scripts or connections", () => {
  const html = readFileSync(new URL("../../../package/chat-workspace/src/ui/index.html", import.meta.url), "utf8")
  expect(html).toContain("img-src 'self' data: blob: http://127.0.0.1:* https:;")
  expect(html).toContain("script-src 'self' http://127.0.0.1:*;")
  expect(html).toContain("connect-src 'self' http://127.0.0.1:*;")
})

test("search suggestions require a click; Enter delegates untouched query to declared browser extension", () => {
  const win = new Window()
  const previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const emitted: Array<{ action: string; id: string; key?: number; query?: string }> = []
    const tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: id => { emitted.push({ action: "open", id }) },
      home: () => { emitted.push({ action: "home", id: "" }) },
      refresh: () => {},
      close: id => { emitted.push({ action: "close", id }) },
      searchSubmit: (id, key, query) => { emitted.push({ action: "search", id, key, query }) },
      searchActivate: (id, key) => { emitted.push({ action: "activate", id, key }) },
      searchClose: (id, key) => { emitted.push({ action: "close-page", id, key }) },
    })
    tabs.update([
      { id: "browser", name: "Browser", description: "Web", icon: "browser",
        installed: true, searchFallback: true, builtIn: true, view: "right.panel" },
      { id: "codex", name: "OpenAI Codex", description: "Codex models",
        icon: "codex", installed: true, view: "right.panel" },
    ] as ExtensionEntry[])
    const input = document.querySelector<HTMLInputElement>(".hh-extension-searchbar input")!
    input.value = "codex"
    input.dispatchEvent(new win.Event("input", { bubbles: true }))
    expect(document.querySelectorAll(".hh-extension-home-entry")).toHaveLength(1)
    expect(document.querySelector(".hh-extension-home-entry")?.textContent).toContain("Codex")
    expect(emitted).toHaveLength(0)
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ action: "search", id: "browser", query: "codex" })
    expect(document.querySelector('.hh-extension-tab[data-active="true"]')?.textContent).toContain("codex")
    const firstKey = emitted[0]!.key
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "browser", tabKey: firstKey, title: "codex - Google Search",
      faviconUrl: "https://www.google.com/favicon.ico",
    } }))
    expect(document.querySelector(".hh-extension-tab[data-active=\"true\"] .hh-extension-tab-title")?.textContent)
      .toBe("codex - Google Search")
    expect(document.querySelector<HTMLImageElement>(
      `.hh-extension-tab[data-tab-key="${firstKey}"] .hh-extension-tab-favicon`)?.src)
      .toBe("https://www.google.com/favicon.ico")
    const favicon = document.querySelector<HTMLImageElement>(
      `.hh-extension-tab[data-tab-key="${firstKey}"] .hh-extension-tab-favicon`)
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "browser", tabKey: firstKey, title: "codex - Google Search",
      faviconUrl: "https://www.google.com/favicon.ico",
    } }))
    expect(document.querySelector(`.hh-extension-tab[data-tab-key="${firstKey}"] .hh-extension-tab-favicon`))
      .toBe(favicon)
    document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
    input.value = "https://example.com/"
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    const searches = emitted.filter(item => item.action === "search")
    expect(searches).toHaveLength(2)
    expect(searches[1]!.key).not.toBe(firstKey)
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "browser", tabKey: searches[1]!.key, title: "Example Domain", faviconUrl: null,
    } }))
    expect(document.querySelector(".hh-extension-tab[data-active=\"true\"] .hh-extension-tab-title")?.textContent)
      .toBe("Example Domain")
    expect(document.querySelector(`.hh-extension-tab[data-tab-key="${firstKey}"] .hh-extension-tab-title`)?.textContent)
      .toBe("codex - Google Search")
    const firstTab = document.querySelector<HTMLButtonElement>(
      '.hh-extension-tab[data-tab-key="' + firstKey + '"] .hh-extension-tab-select')!
    firstTab.click()
    expect(emitted.at(-1)).toMatchObject({ action: "activate", id: "browser", key: firstKey })
    document.querySelector<HTMLButtonElement>(
      '.hh-extension-tab[data-tab-key="' + firstKey + '"] .hh-extension-tab-close')!.click()
    expect(emitted).toContainEqual({ action: "close-page", id: "browser", key: firstKey })
    expect(emitted.filter(item => item.action === "close")).toHaveLength(0)
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "browser", tabKey: firstKey, title: "Stale page", faviconUrl: null,
    } }))
    expect(document.querySelector(".hh-extension-tab-title")?.textContent).not.toBe("Stale page")
    document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
    tabs.select("browser")
    expect(document.querySelector(".hh-extension-tab[data-active=\"true\"] .hh-extension-tab-title")?.textContent)
      .toBe("Tab mới")
    win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
      extensionId: "browser", title: "Wikipedia", faviconUrl: "https://www.wikipedia.org/favicon.ico",
    } }))
    expect(document.querySelector(".hh-extension-tab[data-active=\"true\"] .hh-extension-tab-title")?.textContent)
      .toBe("Wikipedia")
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    void win.happyDOM.close()
  }
})

test("Chromium-style tab throbber replaces favicon only during Browser page loading", () => {
  const win = new Window()
  const oldDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: () => {}, home: () => {}, close: () => {}, refresh: () => {},
      searchSubmit: () => {}, searchActivate: () => {}, searchClose: () => {},
    })
    const css = readFileSync(new URL("../src/extension_tabs.css", import.meta.url), "utf8")
    const browserCss = readFileSync(new URL("../../../plugins/browser/src/panel/embedded.css", import.meta.url), "utf8")
    expect(css).toMatch(/\.hh-extension-searchbar input\s*\{[^}]*font:13px/)
    expect(css).toMatch(/\.hh-extension-home-name\s*\{[^}]*font-size:13px/)
    expect(css).toMatch(/\.hh-extension-search-history-item\s*\{[^}]*font:13px/)
    expect(browserCss).toMatch(/\.hh-browser-start-input\s*\{[^}]*font:13px/)
    expect(browserCss).toMatch(/\.hh-browser-address\s*\{[^}]*font:13px/)
    expect(browserCss).toMatch(/\.hh-browser-history-item\s*\{[^}]*font:13px/)
    expect(css).not.toContain(".hh-extension-search-history-title")
    expect(browserCss).not.toContain(".hh-browser-recent-title")
    expect(document.querySelector(".hh-extension-search-history-title")).toBeNull()
    try {
      const entries = [{ id: "browser", name: "Browser", description: "", icon: "browser",
        installed: true, searchFallback: true, view: "right.panel" }] as ExtensionEntry[]
      tabs.update(entries)
      tabs.select("browser")
      const firstKey = Number(document.querySelector<HTMLElement>(".hh-extension-tab")!.dataset.tabKey)
      const send = (loading: boolean, title: string, faviconUrl = "https://example.com/favicon.ico",
        tabKey = firstKey) =>
        win.dispatchEvent(new win.CustomEvent("hh:extension-tab-metadata", { detail: {
          extensionId: "browser", tabKey, title, faviconUrl, loading,
        } }))
      send(true, "Loading")
      const spinner = document.querySelector<HTMLElement>(".hh-extension-tab-throbber")!
      expect(spinner).not.toBeNull()
      expect(spinner.getAttribute("aria-label")).toBe("Đang tải trang")
      expect(spinner.querySelector("svg path")?.getAttribute("d")).toBe(tabThrobberPath(0))
      expect(document.querySelector(".hh-extension-tab-favicon")).toBeNull()
      expect(css).toContain(".hh-extension-tab-throbber path")
      expect(css).not.toContain("hh-tab-throbber-sweep")
      send(true, "Updated while loading")
      expect(document.querySelector(".hh-extension-tab-throbber")).toBe(spinner)
      expect(document.querySelector(".hh-extension-tab-title")?.textContent).toBe("Updated while loading")
      const firstWrapper = document.querySelector<HTMLElement>(
        `.hh-extension-tab[data-tab-key="${firstKey}"]`)!
      tabs.update(entries)
      expect(document.querySelector(".hh-extension-tab-throbber")).toBe(spinner)
      expect(document.querySelector(`.hh-extension-tab[data-tab-key="${firstKey}"]`)).toBe(firstWrapper)
      document.querySelector<HTMLButtonElement>(".hh-extension-tab-add")!.click()
      expect(spinner.isConnected).toBe(true)
      expect(firstWrapper.querySelector(".hh-extension-tab-throbber")).toBe(spinner)
      const secondKey = Number(document.querySelector<HTMLElement>(
        '.hh-extension-tab[data-active="true"]')!.dataset.tabKey)
      tabs.select("browser")
      send(true, "Second loading", "https://other.example/favicon.ico", secondKey)
      const secondSpinner = document.querySelector<HTMLElement>(
        `.hh-extension-tab[data-tab-key="${secondKey}"] .hh-extension-tab-throbber`)!
      expect(secondSpinner).not.toBe(spinner)
      send(true, "First title changes while second loads")
      expect(firstWrapper.querySelector(".hh-extension-tab-throbber")).toBe(spinner)
      expect(secondSpinner.isConnected).toBe(true)
      firstWrapper.querySelector<HTMLButtonElement>(".hh-extension-tab-select")!.click()
      expect(firstWrapper.querySelector(".hh-extension-tab-throbber")).toBe(spinner)
      expect(secondSpinner.isConnected).toBe(true)
      send(false, "Second loaded", "https://other.example/favicon.ico", secondKey)
      expect(firstWrapper.querySelector(".hh-extension-tab-throbber")).toBe(spinner)
      expect(secondSpinner.isConnected).toBe(false)
      send(false, "Loaded")
      expect(document.querySelector(".hh-extension-tab-throbber")).toBeNull()
      expect(document.querySelector<HTMLImageElement>(".hh-extension-tab-favicon")?.src)
        .toBe("https://example.com/favicon.ico")
      const favicon = document.querySelector(".hh-extension-tab-favicon")
      send(false, "Loaded")
      expect(document.querySelector(".hh-extension-tab-favicon")).toBe(favicon)
      send(true, "Reloaded")
      expect(firstWrapper.querySelector(".hh-extension-tab-throbber")).not.toBeNull()
      send(false, "Unavailable", "invalid://favicon")
      expect(firstWrapper.querySelector(".hh-extension-tab-throbber")).toBeNull()
      expect(firstWrapper.querySelector(".hh-extension-tab-favicon")).toBeNull()
    } finally { tabs.dispose() }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: oldDocument })
    void win.happyDOM.close()
  }
})

test("Chromium throbber sweep and phase-compensated rotation preserve arc geometry", () => {
  const first = tabThrobberAngles(0)
  expect(first.sweep).toBe(-270)
  // The arc first shrinks, then expands, and the next phase compensates
  // the origin by 270° rather than letting the arc jump backward.
  const half = 2000 / 3
  expect(tabThrobberAngles(half / 2).sweep).toBeLessThan(-5)
  expect(tabThrobberAngles(half + half / 2).sweep).toBeGreaterThan(5)
  const boundary = half * 2
  const before = tabThrobberAngles(boundary - .001)
  const after = tabThrobberAngles(boundary + .001)
  const angularError = (left: number, right: number) =>
    Math.abs(((left - right + 540) % 360) - 180)
  expect(angularError(before.start, after.start + after.sweep)).toBeLessThan(.02)
  expect(angularError(before.start + before.sweep, after.start)).toBeLessThan(.02)
  // The base rotation advances one full turn every 1568ms, with the
  // Chromium-specific sweep phase and extra 270° steps left intact.
  const a = tabThrobberAngles(250)
  const b = tabThrobberAngles(250 + 1568)
  expect(Number.isFinite(a.start)).toBe(true)
  expect(Number.isFinite(b.start)).toBe(true)
  const shape = tabThrobberPath(250)
  expect(shape).toMatch(/^M [-\d.]+ [-\d.]+ A 6 6 0 [01] [01] [-\d.]+ [-\d.]+$/)
  for (let step = 0; step <= 200; step++) {
    const angles = tabThrobberAngles(step * 33)
    expect(Math.abs(angles.sweep)).toBeGreaterThanOrEqual(5)
    expect(Math.abs(angles.sweep)).toBeLessThanOrEqual(270)
  }
})

test("Host drives a single shared throbber frame loop and cancels it when loading ends", () => {
  const win = new Window()
  const originalDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  let nextId = 0
  const pending = new Map<number, FrameRequestCallback>()
  win.requestAnimationFrame = callback => {
    pending.set(++nextId, callback)
    return nextId
  }
  win.cancelAnimationFrame = id => { pending.delete(id) }
  try {
    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    const tabs = createExtensionTabs({
      icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      open: () => {}, home: () => {}, close: () => {}, refresh: () => {},
      searchSubmit: () => {}, searchActivate: () => {}, searchClose: () => {},
    })
    const dispatch = (loading: boolean) => win.dispatchEvent(
      new win.CustomEvent("hh:extension-tab-metadata", { detail: {
        extensionId: "browser", title: "Loading", loading, faviconUrl: null,
      } }))
    try {
      const entries = [{ id: "browser", name: "Browser", icon: "browser",
        view: "right.panel", installed: true }] as ExtensionEntry[]
      tabs.update(entries)
      tabs.select("browser")
      dispatch(true)
      expect(pending.size).toBe(1)
      const path = document.querySelector<SVGPathElement>(".hh-extension-tab-throbber path")!
      const firstShape = path.getAttribute("d")
      const [frameId, callback] = [...pending][0]!
      pending.delete(frameId)
      callback(win.performance.now() + 400)
      expect(path.getAttribute("d")).not.toBe(firstShape)
      expect(pending.size).toBe(1)
      tabs.update(entries)
      dispatch(true)
      expect(document.querySelector(".hh-extension-tab-throbber path")).toBe(path)
      expect(pending.size).toBe(1)
      dispatch(false)
      expect(pending.size).toBe(0)
      dispatch(true)
      expect(pending.size).toBe(1)
    } finally {
      tabs.dispose()
      expect(pending.size).toBe(0)
    }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument })
    void win.happyDOM.close()
  }
})
