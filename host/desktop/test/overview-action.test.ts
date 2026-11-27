import { error, object } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
const testViewProtocol = { error, object, normalizeError: normalize_error }
import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { Window } from "happy-dom"
import { createOverviewPanel } from "../../renderer/src/overview_panel.owner.js"
import { createViewContributionOwner } from "../../renderer/src/view_contributions.owner.js"
import { createHostLanguageOwner } from "../../renderer/src/language_owner.js"
import type { OverviewContribution } from "@hh/desktop-protocol/types"
type ExtensionEntry = {id:string;name:string;icon:string;installed?:boolean;iconUrl?:string;overview?:OverviewContribution;[key:string]:unknown}

test("native primary Overview suppresses only the duplicate Host painted box", async () => {
  const dom = new Window()
  try {
    const stylesheet = dom.document.createElement("style")
    stylesheet.textContent = readFileSync(new URL("../../renderer/src/overview_panel.css", import.meta.url), "utf8")
    dom.document.head.append(stylesheet)
    dom.document.body.innerHTML = '<main id="hh-host-workspace">' +
      '<section class="hh-chat-container" data-host-overview-open="true">' +
      '<section id="hh-overview-panel" class="hh-overview-panel">Tổng quan</section>' +
      '</section></main>'
    const chat = dom.document.querySelector<HTMLElement>(".hh-chat-container")!
    const original = dom.document.querySelector<HTMLElement>(".hh-overview-panel")!
    expect(dom.getComputedStyle(original).visibility).toBe("visible")
    // With an offloaded WebContentsView the Host box must not protrude above
    // its native child or create a second rounded background behind the mirror.
    chat.classList.add("hh-chat-native-shell")
    expect(dom.getComputedStyle(original).visibility).toBe("hidden")
    expect(dom.getComputedStyle(original).pointerEvents).toBe("none")
    expect(original.hidden).toBe(false) // Host state/actions/reserve unchanged
    expect(chat.dataset.hostOverviewOpen).toBe("true")
    // Native open failure: legacy ChatContainer must paint the original box.
    chat.classList.remove("hh-chat-native-shell")
    expect(dom.getComputedStyle(original).visibility).toBe("visible")
  } finally {
    await dom.happyDOM.abort()
  }
})

test("Open File uses a summary-free Overview trigger with the same asset icon, typography and action", async () => {
  const dom = new Window()
  const previousDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document })
  try {
    document.body.innerHTML = '<main id="hh-host-workspace"><section class="hh-chat-container">' +
      '<span id="anchor" data-host-overview-anchor></span></section></main>'
    const views = createViewContributionOwner({ protocol: testViewProtocol })
    const language = createHostLanguageOwner("vi")
    const activations: string[] = []
    const panel = createOverviewPanel({ views, language,
      openExtension: async id => { activations.push(id) },
      openCatalog: () => undefined,
      report: cause => { throw cause },
    })
    const iconUrl = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')
    panel.setEntries([{ id: "open-file", name: "Open File", description: "File viewer", version: "1",
      icon: "asset:icon.svg", iconUrl, location: "Right Panel", view: "right.panel",
      capability: "panel.open-file", installed: true,
      overview: { enabled: true, label: "Open File", labels: { vi: "Mở file", en: "Open File" },
        icon: "extension", summary: "text", action: "open-extension", target: "open-file" }
    } as ExtensionEntry])
    const detach = panel.attach("anchor")
    document.getElementById("hh-overview-toggle")!.click()
    const selectRow = () => document.querySelector<HTMLButtonElement>('[data-extension-id="open-file"]')!
    expect(selectRow().textContent).toBe("Mở file")
    expect(selectRow().querySelector(".hh-overview-summary")).toBeNull()
    const icon = selectRow().querySelector<HTMLElement>(".extension-asset-icon")!
    expect(icon).not.toBeNull()
    expect(icon.tagName).toBe("IMG")
    expect(icon.getAttribute("src")).toBe(iconUrl)
    expect(icon.classList.contains("icon")).toBe(true)
    selectRow().click()
    await Promise.resolve()
    language.set("en")
    expect(selectRow().textContent).toBe("Open File")
    selectRow().click()
    await Promise.resolve()
    expect(activations).toEqual(["open-file", "open-file"])
    detach()
    panel.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previousDocument })
    await dom.happyDOM.abort()
  }
})

test("detached Host Overview publishes and accepts only its own available actions", async () => {
  const dom = new Window()
  const previousDocument = globalThis.document
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document })
  try {
    const language = createHostLanguageOwner("vi")
    const views = createViewContributionOwner({ protocol: testViewProtocol })
    const actions: string[] = []
    const snapshots: { visible: boolean; html: string; title: string }[] = []
    const panel = createOverviewPanel({ views, language, error,
      openExtension: async id => { actions.push(id) }, openCatalog: () => { actions.push("catalog") },
      report: cause => { throw cause }, onPresentationChange: value => { snapshots.push(value) } })
    expect(panel.getPresentation()).toEqual({ visible: false, html: "", title: "Tổng quan" })
    expect(() => panel.dispatchAction("catalog")).toThrow()
    panel.dispatchAction("toggle")
    expect(panel.getPresentation().visible).toBe(true)
    expect(panel.getPresentation().html).toContain('data-hh-overview-action="catalog"')
    expect(dom.document.getElementById("hh-overview-panel")).toBeNull()
    expect(() => panel.dispatchAction("extension:unknown")).toThrow()
    panel.dispatchAction("catalog")
    expect(actions).toEqual(["catalog"])
    language.set("en")
    expect(snapshots.at(-1)?.title).toBe("Overview")
    panel.dispatchAction("dismiss")
    expect(snapshots.at(-1)).toEqual({ visible: false, html: "", title: "Overview" })
    panel.dispose()
  } finally {
    Object.defineProperty(globalThis, "document", { configurable: true, value: previousDocument })
    await dom.happyDOM.abort()
  }
})
