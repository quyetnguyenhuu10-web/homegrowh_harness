import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Window } from "happy-dom"
import { installWorkspaceFrameOwner, WORKSPACE_FRAME_SLOTS } from "../../renderer/src/workspace_frame.owner.js"

test("Host allocates persistent Home, chat, MCP and Personalization panel outlets", () => {
  const win = new Window()
  const originals = new Map<string, PropertyDescriptor | undefined>()
  const globals = {
    window: win,
    document: win.document,
    localStorage: win.localStorage,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: FrameRequestCallback) => win.requestAnimationFrame(callback),
    cancelAnimationFrame: (id: number) => win.cancelAnimationFrame(id),
  }
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  try {
    const outlet = win.document.createElement("main")
    outlet.id = "hh-host-workspace"
    win.document.body.append(outlet)
    const owner = installWorkspaceFrameOwner(outlet)
    try {
      const slots = Object.fromEntries(Object.entries(WORKSPACE_FRAME_SLOTS).map(([name, id]) => {
        const element = win.document.getElementById(id)
        expect(element).not.toBeNull()
        return [name, element]
      }))
      const frame = win.document.getElementById("hh-host-workspace-frame")!
      const navigation = slots.navigation as HTMLElement
      const chat = slots.chat as HTMLElement
      const app = win.document.getElementById("hh-host-workspace-application")!
      expect(frame.classList.contains("hh-chat-layout")).toBe(false)
      expect(outlet.querySelectorAll(".hh-app-rail")).toHaveLength(1)
      expect(outlet.querySelectorAll(".left-panel-host")).toHaveLength(1)
      expect(outlet.querySelectorAll(".hh-chat-pane")).toHaveLength(1)
      expect(outlet.querySelectorAll(".hh-host-navigation-split-line")).toHaveLength(1)
      expect(outlet.querySelector("#hh-host-workspace-content")).not.toBeNull()
      expect(app.contains(slots.application)).toBe(true)
      expect((slots.application as HTMLElement).contains(slots.applicationNavigation)).toBe(false)
      // Clearing an extension's content must NEVER destroy the Host chrome.
      outlet.querySelector("#hh-host-workspace-content")!.replaceChildren()
      ;(slots.application as HTMLElement).replaceChildren()
      for (const id of Object.values(WORKSPACE_FRAME_SLOTS))
        expect(win.document.getElementById(id)).not.toBeNull()
      expect(app.hidden).toBe(true)
      owner.setState({ view: "mcp", navigationOpen: false })
      expect(frame.dataset.applicationView).toBe("mcp")
      expect(frame.dataset.navigationOpen).toBe("false")
      expect(navigation.getAttribute("aria-hidden")).toBe("true")
      expect(chat.getAttribute("aria-hidden")).toBe("true")
      expect(app.hidden).toBe(false)
      expect(outlet.querySelector("#hh-host-workspace-app-shell")!.classList.contains("hh-mcp-workspace")).toBe(true)
      owner.setState({ view: "personalization", navigationOpen: true })
      expect(outlet.querySelector("#hh-host-workspace-app-shell")!.classList.contains("hh-personalization")).toBe(true)
      owner.setState({ view: "home", navigationOpen: true })
      expect(navigation.getAttribute("aria-hidden")).toBe("false")
      expect(chat.getAttribute("aria-hidden")).toBe("false")
      expect(app.hidden).toBe(true)
      expect(win.document.getElementById(WORKSPACE_FRAME_SLOTS.navigation)).toBe(navigation)
      expect(win.document.getElementById(WORKSPACE_FRAME_SLOTS.chat)).toBe(chat)
    } finally { owner.dispose() }
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    void win.happyDOM.abort()
  }
})

test("Legacy Host frame owns its outer border and corner, without overlay or double separators", () => {
  const root = new URL("../../renderer/src/", import.meta.url)
  const css = readFileSync(new URL("workspace_frame.css", root), "utf8")
  const preload = readFileSync(new URL("renderer_bootstrap.public.ts", root), "utf8")
  const pluginLayout = readFileSync(
    new URL("../../../package/chat-ui-react/src/presentation/navigation/navigation.public.tsx", import.meta.url), "utf8")
  expect(preload).toContain("installWorkspaceFrameOwner")
  expect(preload).toContain("...WORKSPACE_FRAME_SLOTS")
  expect(preload).toContain('runtimeId: "hh-host-workspace-content"')
  expect(pluginLayout).toContain('target("chat"))')
  expect(pluginLayout).toContain("NavigationVisibilityContext.Provider value={visible}")
  expect(pluginLayout).toContain("createPortal(<HomeRail")
  const shellCss = readFileSync(new URL("desktop_shell.css", root), "utf8")
  expect(shellCss).toContain("--hh-frame-border:#3b3b3b")
  expect(css).toContain("--hh-left-frame-stroke:#292929")
  expect(css).toMatch(/#hh-host-shell > \.hh-right-panel-slot\s*\{[^}]*border-top-color:var\(--hh-left-frame-stroke\);[^}]*border-right-color:var\(--hh-left-frame-stroke\);/)
  expect(css).toContain("border-top:1px solid var(--hh-left-frame-stroke)")
  expect(css).toContain("border-left:1px solid var(--hh-left-frame-stroke)")
  expect(css).toContain("border-top-left-radius:16px")
  expect(css).toMatch(/#hh-host-shell:has\(> #hh-host-panel\[data-shell-open="false"\]\) #hh-host-workspace-frame > \.hh-chat-pane\s*\{[^}]*border-right:1px solid var\(--hh-left-frame-stroke\)/)
  // Both navigation states share the actual expanded navigation stroke,
  // rather than translucent edges blended against different backgrounds.
  expect(css).toMatch(/#hh-host-workspace-frame > \.left-panel-host\s*\{[^}]*border-top:1px solid var\(--hh-left-frame-stroke\); border-left:1px solid var\(--hh-left-frame-stroke\)/)
  expect(css).toMatch(/#hh-host-workspace-frame > \.hh-chat-pane\s*\{[^}]*border-top:1px solid var\(--hh-left-frame-stroke\)/)
  expect(shellCss).toContain("inset:0 4px 4px 0")
  expect(shellCss).toContain("border-radius:0 16px 16px 0")
  expect(shellCss).toContain("border:1px solid var(--hh-frame-border)")
  expect(css).toContain("border-radius:16px 0 0 16px")
  expect(css).toContain("border-bottom:1px solid var(--hh-frame-border)")
  // Collapsing the conversation navigation removes its redundant border,
  // not the continuous rounded border of the Chat pane.
  expect(css).toMatch(/#hh-host-workspace-frame\[data-navigation-open="false"\] > \.left-panel-host\s*\{[^}]*border:0;/)
  expect(css).toMatch(/#hh-host-workspace-frame\[data-navigation-open="false"\]\[data-application-view="home"\] > \.hh-chat-pane\s*\{[^}]*border-left:1px solid var\(--hh-left-frame-stroke\);/)
  // The real resize separator remains available while navigation is expanded.
  expect(css).toContain("#hh-host-workspace-navigation-split:is(:hover,:focus-visible,:active) > .hh-host-navigation-split-line")
  // The navigation and right-panel splitters remain Host-owned layout,
  // independently of the Demo B native renderer's geometry IPC.
  expect(css).toContain("--hh-host-navigation-split-width:12px")
  expect(shellCss).toContain("--hh-right-panel-split-width:4px")
  // The full-width header owns its existing continuous bottom border;
  // only the native CONTENT slot reserves the 6px splitter hit area.
  // Padding the pane itself leaves a 6px gap in the header separator.
  expect(css).toContain("--hh-chat-native-navigation-gutter:calc(var(--hh-host-navigation-split-width) / 2)")
  expect(css).toContain(".hh-chat-native-shell > .chat-header")
  expect(css).toContain("padding-left:calc(24px + var(--hh-chat-native-navigation-gutter,0px))")
  expect(css).toContain(".hh-chat-native-shell > .hh-chat-native-content")
  expect(css).toContain("margin-left:var(--hh-chat-native-navigation-gutter,0px)")
  expect(css).not.toContain("padding-left:calc(var(--hh-host-navigation-split-width) / 2)")
  expect(css).toContain('data-shell-open="false"')
  expect(css).toContain("border:0; border-radius:0")
  expect(css).not.toContain("::before")
  expect(css).not.toContain("rgba(255,255,255,.14)")
})

test("Host collapsed navigation restores New Chat in the chat header without showing it when expanded", () => {
  const win = new Window()
  try {
    const sdkCss = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/styles.css",
      import.meta.url), "utf8")
    const hostCss = readFileSync(new URL("../../renderer/src/workspace_frame.css", import.meta.url), "utf8")
    const sdkStyle = win.document.createElement("style")
    sdkStyle.textContent = sdkCss
    const hostStyle = win.document.createElement("style")
    hostStyle.textContent = hostCss
    win.document.head.append(sdkStyle, hostStyle)
    const frame = win.document.createElement("div")
    frame.id = "hh-host-workspace-frame"
    frame.dataset.navigationOpen = "true"
    frame.dataset.applicationView = "home"
    frame.innerHTML = '<div class="hh-chat-pane"><div class="hh-chat-container"><header class="chat-header">' +
      '<button type="button" class="chat-header__new-chat" aria-label="Cuộc trò chuyện mới">New Chat</button>' +
      '</header></div></div>'
    win.document.body.append(frame)
    const newChat = frame.querySelector<HTMLButtonElement>(".chat-header__new-chat")!
    let count = 0
    newChat.addEventListener("click", () => { count++ })
    const hostRule = [...(hostStyle.sheet?.cssRules ?? [])]
      .find(rule => rule.cssText.includes(".chat-header__new-chat"))
    expect(hostRule?.cssText).toContain("display: grid")
    const collapsedSelector = '#hh-host-workspace-frame[data-navigation-open="false"] .chat-header__new-chat'
    expect(frame.getAttribute("data-navigation-open")).toBe("true")
    expect(sdkCss).toMatch(/\.hh-chat-container \.chat-header__new-chat\s*\{\s*display:\s*none;/)
    frame.dataset.navigationOpen = "false"
    expect(newChat.matches(collapsedSelector)).toBe(true)
    newChat.click()
    expect(count).toBe(1)
    frame.dataset.navigationOpen = "true"
    expect(frame.getAttribute("data-navigation-open")).toBe("true")
  } finally {
    void win.happyDOM.abort()
  }
})
