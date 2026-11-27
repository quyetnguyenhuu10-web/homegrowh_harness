import { test, expect } from "bun:test"
import { Window } from "happy-dom"
import { extensionIcon as workspaceIcon } from "../../renderer/src/extension_workspace.owner.js"
import { extensionIcon as sharedIcon } from "../../renderer/src/extension_icon.shared_leaf.js"
import { createHostLanguageOwner } from "../../renderer/src/language_owner.js"
import type { HostLanguageOwner } from "../../renderer/src/language_owner.contract.js"

test("the Extension Store and Overview retain the exact same DOM icon factory", async () => {
  expect(workspaceIcon).toBe(sharedIcon)
  const window = new Window()
  const previous = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: window.document })
  try {
    const asset = sharedIcon("asset:icon.svg", "data:image/svg+xml;base64,PHN2Zy8+") as HTMLElement
    expect(asset.className).toBe("icon extension-asset-icon")
    expect(asset.tagName).toBe("IMG")
    expect(asset.getAttribute("src")).toBe("data:image/svg+xml;base64,PHN2Zy8+")
    expect(asset.style.maskImage).toBe("")
    expect(() => sharedIcon("asset:icon.svg")).toThrow("Extension icon asset was not resolved")
    const browser = sharedIcon("browser") as SVGElement
    expect(browser.tagName.toLowerCase()).toBe("svg")
    expect(browser.classList.contains("icon")).toBe(true)
    expect(browser.getAttribute("viewBox")).toBe("0 0 24 24")
    for (const name of ["extensions", "openai", "codex", "git", "refresh", "chevron"]) {
      const svg = sharedIcon(name) as SVGElement
      expect(svg.tagName.toLowerCase()).toBe("svg")
      expect(svg.classList.contains("icon")).toBe(true)
      expect(svg.getAttribute("aria-hidden")).toBe("true")
      expect(svg.querySelector("path")?.getAttribute("d")?.length).toBeGreaterThan(5)
    }
    expect((sharedIcon("git") as SVGElement).getAttribute("viewBox")).toBe("1 1 22 22")
    expect((sharedIcon("codex") as SVGElement).getAttribute("viewBox")).toBe("-1 -1 26 26")
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previous })
    await window.happyDOM.abort()
  }
})

test("Host language subscription port has the same immediate and unsubscribe semantics", () => {
  const owner: HostLanguageOwner = createHostLanguageOwner()
  const changes: string[] = []
  const stop = owner.subscribe(value => changes.push(value))
  owner.set("en")
  owner.set("en")
  stop()
  owner.set("vi")
  expect(changes).toEqual(["vi", "en"])
  expect(owner.current()).toBe("vi")
})
