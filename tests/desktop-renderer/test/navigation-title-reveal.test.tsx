import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ConversationNavigation } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import { createConversationNavigationState } from "../../../package/chat-ui-react/src/presentation/navigation/state.public.js"

test("ordinary, repository and menu conversation titles fade and scroll instead of showing ellipses", async () => {
  const window = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const
  const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  const observers: Array<{ callback: () => void; nodes: Element[] }> = []
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? window
      : key === "ResizeObserver" ? class {
        private entry = { callback: () => {}, nodes: [] as Element[] }
        constructor(callback: () => void) { this.entry.callback = callback; observers.push(this.entry) }
        observe(node: Element) { this.entry.nodes.push(node) }
        disconnect() {}
      } : window[key as keyof Window] })
  const mount = window.document.createElement("div")
  window.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const long = "A very long conversation name that is clipped"
  const items = [
    { kind: "conversation" as const, id: "plain", title: long },
    { kind: "repository" as const, path: "D:/repo", name: "Repo", conversations: [
      { kind: "conversation" as const, id: "repo-conversation", title: long },
    ] },
  ]
  try {
    await act(async () => { root.render(<ConversationNavigation items={items}
      state={createConversationNavigationState("plain", null)}
      requestBuffer={{ push() {} }}/>) })
    await act(async () => {
      mount.querySelector<HTMLButtonElement>(".left-panel__conversation-menu-button")!.click()
    })
    const titles = [...mount.querySelectorAll<HTMLElement>(".left-panel__conversation-title-viewport")]
    // One plain row, one repository row, and both entries in the chooser.
    expect(titles.length).toBe(4)
    for (const viewport of titles) {
      const text = viewport.querySelector<HTMLElement>(".left-panel__conversation-title-text")!
      expect(text.textContent).toBe(long)
      Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 90 })
      Object.defineProperty(text, "scrollWidth", { configurable: true, value: 270 })
    }
    await act(async () => { for (const observer of observers) observer.callback() })
    for (const viewport of titles) {
      expect(viewport.classList.contains("is-overflowing")).toBe(true)
      expect(viewport.style.getPropertyValue("--left-panel-conversation-title-shift")).toBe("-180px")
      expect(viewport.style.getPropertyValue("--left-panel-conversation-title-duration")).toBe("5000ms")
    }
    Object.defineProperty(titles[0], "clientWidth", { configurable: true, value: 300 })
    await act(async () => { for (const observer of observers) observer.callback() })
    expect(titles[0].classList.contains("is-overflowing")).toBe(false)
    expect(titles[0].style.getPropertyValue("--left-panel-conversation-title-duration")).toBe("")

    const css = readFileSync(new URL(
      "../../../package/chat-ui-react/src/presentation/navigation/LeftPanel.css", import.meta.url), "utf8")
    const overrides = readFileSync(new URL(
      "../../../package/chat-ui-react/src/presentation/navigation/styles.css", import.meta.url), "utf8")
    expect(css).toContain(".left-panel__conversation-title-viewport.is-overflowing")
    expect(css).toContain("calc(100% - 18px)")
    expect(css).toContain(".left-panel__conversation:is(:hover, :focus-visible)")
    expect(css).toContain("@media (prefers-reduced-motion: reduce)")
    expect(overrides).toMatch(/\.hh-ui \.left-panel__conversation-title-text\s*\{[^}]*text-overflow: clip;/)
    expect(overrides).not.toMatch(/\.hh-ui \.left-panel__conversation-title-text\s*\{[^}]*text-overflow: ellipsis;/)
    const defaultRow = overrides.match(/\.hh-ui \.left-panel__conversation-row > \.left-panel__conversation\s*\{([^}]*)\}/)?.[1] ?? ""
    expect(defaultRow).toContain("padding-right: 10px;")
    expect(overrides).toMatch(/\.hh-ui \.left-panel__conversation-row:is\(:hover, :focus-within\) > \.left-panel__conversation,[\s\S]*?padding-right: 34px;/)
    expect(overrides).toMatch(/\.hh-ui \.left-panel__conversation-actions-button\s*\{[^}]*pointer-events: none;/)
    expect(overrides).toMatch(/@media \(hover: none\)\s*\{[^}]*padding-right: 34px;/)
    const host = readFileSync(new URL("../../../host/renderer/src/extension_tabs.owner.ts", import.meta.url), "utf8")
    expect(host).toContain("TAB_TITLE_SPEED_PX_PER_SECOND = 36")
  } finally {
    await act(async () => { root.unmount() })
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})
