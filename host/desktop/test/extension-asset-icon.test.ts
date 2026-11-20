import { error as catalogError, object as catalogObject } from "@hh/desktop-protocol"
const testCatalogProtocol = { error: catalogError, object: catalogObject }
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Window } from "happy-dom"
import { createExtensionCatalog } from "../src/extension_catalog.owner.js"
import { extensionIcon } from "../src/extension_workspace.owner.js"
import { createExtensionTabs } from "../src/extension_tabs.owner.js"

test("shipped Open File SVG reaches Host home and tab without the four-square fallback", async () => {
  const base = resolve(import.meta.dir, "../../../.verify-audit")
  await mkdir(base, { recursive: true })
  const profile = await mkdtemp(join(base, "open-file-asset-icon-"))
  const win = new Window()
  const prior = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const catalog = await createExtensionCatalog(resolve(import.meta.dir, "../../../configs/extension.toml"), profile, testCatalogProtocol)
    const entry = (await catalog.list()).find(candidate => candidate.id === "open-file")!
    expect(entry.icon).toBe("asset:icon.svg")
    expect(entry.iconUrl).toStartWith("data:image/svg+xml;base64,")
    const icon = extensionIcon(entry.icon, entry.iconUrl) as HTMLElement
    expect(icon.tagName).toBe("IMG")
    expect(icon.classList.contains("extension-asset-icon")).toBe(true)
    expect(icon.getAttribute("src")).toBe(entry.iconUrl)
    expect(icon.style.maskImage).toBe("")
    expect(() => extensionIcon(entry.icon)).toThrow("Extension icon asset was not resolved")

    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    let tabs!: ReturnType<typeof createExtensionTabs>
    tabs = createExtensionTabs({
      icon: extensionIcon,
      open: id => tabs.select(id),
      home: () => tabs.select(null),
      refresh: () => undefined,
      close: () => undefined,
      searchSubmit: () => undefined,
      searchActivate: () => undefined,
      searchClose: () => undefined,
    })
    tabs.update([{ ...entry, installed: true }])
    expect(document.querySelector('.hh-extension-home-entry[data-extension-id="open-file"] .extension-asset-icon')).not.toBeNull()
    document.querySelector<HTMLButtonElement>('.hh-extension-home-entry[data-extension-id="open-file"]')!.click()
    const tabIcon = document.querySelector<HTMLElement>('.hh-extension-tab[data-active="true"] .extension-asset-icon')
    expect(tabIcon?.tagName).toBe("IMG")
    expect(tabIcon?.getAttribute("src")).toBe(entry.iconUrl)
    expect(document.querySelector('.hh-extension-tab[data-active="true"] svg.icon')).toBeNull()
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: prior })
    await win.happyDOM.close()
    await rm(profile, { recursive: true, force: true })
  }
})

test("official Antigravity multicolor SVG stays colored in extension home and tab", async () => {
  const base = resolve(import.meta.dir, "../../../.verify-audit")
  await mkdir(base, { recursive: true })
  const profile = await mkdtemp(join(base, "antigravity-color-icon-"))
  const win = new Window()
  const prior = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const catalog = await createExtensionCatalog(resolve(import.meta.dir, "../../../configs/extension.toml"), profile, testCatalogProtocol)
    const entry = (await catalog.list()).find(candidate => candidate.id === "antigravity")!
    expect(entry.icon).toBe("asset:icon.svg")
    expect(entry.iconUrl).toStartWith("data:image/svg+xml;base64,")
    const svg = Buffer.from(entry.iconUrl!.split(",")[1]!, "base64").toString()
    expect(svg).toContain('viewBox="15 15 150 150"')
    expect(svg).toContain('fill="#3186FF"')
    expect(svg).toContain('fill="#FC413D"')
    expect(svg).toContain('fill="#00B95C"')
    const image = extensionIcon(entry.icon, entry.iconUrl) as HTMLImageElement
    expect(image.tagName).toBe("IMG")
    expect(image.className).toBe("icon extension-asset-icon")
    expect(image.getAttribute("src")).toBe(entry.iconUrl)
    expect(image.style.maskImage).toBe("")
    expect(() => extensionIcon(entry.icon)).toThrow("Extension icon asset was not resolved")

    document.body.innerHTML = '<div id="hh-host-panel"><div id="hh-extension-tabs"></div>' +
      '<div id="hh-extension-content"><section id="hh-extension-view"></section></div></div>'
    let tabs!: ReturnType<typeof createExtensionTabs>
    tabs = createExtensionTabs({
      icon: extensionIcon, open: id => tabs.select(id), home: () => tabs.select(null),
      refresh: () => undefined, close: () => undefined,
      searchSubmit: () => undefined, searchActivate: () => undefined,
      searchClose: () => undefined,
    })
    tabs.update([{ ...entry, installed: true }])
    const homeIcon = document.querySelector<HTMLImageElement>(
      '.hh-extension-home-entry[data-extension-id="antigravity"] img.extension-asset-icon')
    expect(homeIcon?.src).toBe(entry.iconUrl)
    document.querySelector<HTMLButtonElement>(
      '.hh-extension-home-entry[data-extension-id="antigravity"]')!.click()
    const tabIcon = document.querySelector<HTMLImageElement>(
      '.hh-extension-tab[data-active="true"] img.extension-asset-icon')
    expect(tabIcon?.src).toBe(entry.iconUrl)
    tabs.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: prior })
    await win.happyDOM.close()
    await rm(profile, { recursive: true, force: true })
  }
})

test("every shipped extension icon shares Host sizing class across glyph and asset sources", async () => {
  const base = resolve(import.meta.dir, "../../../.verify-audit")
  await mkdir(base, { recursive: true })
  const profile = await mkdtemp(join(base, "extension-icon-sizing-"))
  const win = new Window()
  const prior = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document })
  try {
    const catalog = await createExtensionCatalog(resolve(import.meta.dir, "../../../configs/extension.toml"), profile, testCatalogProtocol)
    const entries = await catalog.list()
    expect(entries.length).toBeGreaterThan(4)
    for (const entry of entries) {
      const icon = extensionIcon(entry.icon, entry.iconUrl)
      expect(icon.classList.contains("icon")).toBe(true)
      expect(icon.getAttribute("aria-hidden")).toBe("true")
    }
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: prior })
    await win.happyDOM.close()
    await rm(profile, { recursive: true, force: true })
  }
})
