import { expect, test } from "bun:test"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { NativeChatPanel, installNativeOverviewReserve, useNativeChatSurface } from "../../../package/chat-workspace/src/ui/native_surface.js"
import { NativePrimaryChatShell } from "../../../package/chat-workspace/src/ui/native_primary_header.js"

test("native Chat Workspace surface replaces the portal, closes its own grant, and restores UI on failure", async () => {
  const browser = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? browser
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name)
        ? (browser[name as "getComputedStyle"] as Function).bind(browser)
        : browser[name as keyof Window] })
  const mount = browser.document.createElement("div")
  const outlet = browser.document.createElement("div")
  outlet.id = "native-slot"
  const workspace = browser.document.createElement("div")
  workspace.id = "hh-host-workspace"
  workspace.append(mount, outlet)
  browser.document.body.append(workspace)
  const root = createRoot(mount as unknown as HTMLElement)
  const open: string[] = [], openedSlots: string[] = [], closed: string[] = [], failures: unknown[] = []
  let rejectOpen: ((cause: Error) => void) | undefined
  const bridge = { chatSurfaces: {
    open(request: { surfaceId: string; slotId: string }) {
      open.push(request.surfaceId)
      openedSlots.push(request.slotId)
      expect(request.slotId).not.toBe("native-slot")
      expect(browser.document.getElementById(request.slotId)?.closest(".hh-native-chat-embed")).not.toBeNull()
      expect(browser.document.getElementById(request.slotId)?.children.length).toBe(0)
      if (request.surfaceId === "first") {
        const guest = browser.document.createElement("webview")
        guest.id = "host-owned-webview"
        browser.document.getElementById(request.slotId)!.append(guest)
      }
      return request.surfaceId === "second" ? new Promise<void>((_, reject) => { rejectOpen = reject })
        : Promise.resolve()
    },
    async close(surfaceId: string) { closed.push(surfaceId) },
  } }
  Object.defineProperty(browser, "desktopNative", { configurable: true, value: bridge })
  const render = (surfaceId: string) => createElement(NativeChatPanel, {
    request: { surfaceId, slotId: "native-slot", conversationId: "conversation", kind: "sidebar" as const },
    onFailure: (cause: unknown) => failures.push(cause),
  }, createElement("div", { id: "legacy" }, "original viewport"))
  try {
    await act(async () => root.render(render("first")))
    expect(open).toEqual(["first"])
    expect(outlet.firstElementChild?.classList.contains("hh-native-chat-embed")).toBe(true)
    expect(browser.document.getElementById(openedSlots[0]!)?.classList.contains("hh-native-chat-embed-content")).toBe(true)
    expect(outlet.querySelector("#legacy")).toBeNull()
    expect(outlet.querySelector(".hh-chat-native-placeholder")).toBeNull()
    expect(outlet.querySelector("#host-owned-webview")?.tagName.toLowerCase()).toBe("webview")
    await act(async () => root.render(render("first")))
    expect(outlet.querySelector("#host-owned-webview")).not.toBeNull()

    await act(async () => root.render(render("second")))
    expect(open).toEqual(["first", "second"])
    expect(closed).toContain("first")
    await act(async () => { rejectOpen?.(new Error("failed to create WebContentsView")); await Promise.resolve() })
    expect(failures).toHaveLength(1)
    expect(outlet.querySelector("#legacy")?.textContent).toBe("original viewport")

    await act(async () => root.unmount())
    expect(closed).toContain("second")
    expect(outlet.children.length).toBe(0)
  } finally {
    if (workspace.isConnected) workspace.remove()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await browser.happyDOM.abort()
  }
})

test("primary native surface retains the Host Overview anchor, title, New Chat and a below-header child slot", async () => {
  const browser = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? browser
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name)
        ? (browser[name as "getComputedStyle"] as Function).bind(browser)
        : browser[name as keyof Window] })
  const mount = browser.document.createElement("main")
  mount.id = "hh-host-workspace"
  browser.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  let created = 0, closed = 0, overviewAttached = 0, overviewReleased = 0, newChats = 0
  const bridge = {
    chatSurfaces: {
      async open(request: { slotId: string }) {
        const child = browser.document.getElementById(request.slotId)
        expect(child).not.toBeNull()
        expect(child!.previousElementSibling?.className).toBe("chat-header")
        expect(child!.closest(".hh-chat-container")).not.toBeNull()
        expect(child!.children).toHaveLength(0)
        const guest = browser.document.createElement("webview")
        guest.id = "primary-host-webview"
        child!.append(guest)
        created++
      },
      async close() { closed++ },
    },
    mountOverviewAction(slotId: string) {
      const slot = browser.document.getElementById(slotId)
      expect(slot).not.toBeNull()
      expect(slot?.hasAttribute("data-host-overview-anchor")).toBe(true)
      const panel = browser.document.createElement("section")
      panel.className = "hh-overview-panel"
      const button = browser.document.createElement("button")
      button.id = "hh-overview-toggle"
      slot!.append(button)
      slot!.closest(".hh-chat-container")!.append(panel)
      overviewAttached++
      return () => { panel.remove(); button.remove(); overviewReleased++ }
    },
  }
  Object.defineProperty(browser, "desktopNative", { configurable: true, value: bridge })
  function Fixture({ title }: { title: string }) {
    const native = useNativeChatSurface({ surfaceId: "primary", slotId: "hh-native-primary-content",
      conversationId: "conversation", kind: "primary" })
    return native ? createElement(NativePrimaryChatShell, {
      title, newChatLabel: "New Chat", slotId: "hh-native-primary-content",
      newChatIcon: createElement("svg", { "data-test-new-chat-icon": "" }),
      onNewConversation: () => { newChats++ }, mountOverviewAction: bridge.mountOverviewAction,
    }) : null
  }
  try {
    await act(async () => root.render(createElement(Fixture, { title: "First conversation" })))
    expect(created).toBe(1)
    expect(overviewAttached).toBe(1)
    expect(mount.querySelectorAll(".chat-header")).toHaveLength(1)
    expect(mount.querySelector(".chat-header__new-chat [data-test-new-chat-icon]")).not.toBeNull()
    expect(mount.querySelector(".chat-header__title")?.textContent).toBe("First conversation")
    expect(mount.querySelector(".hh-overview-panel")?.parentElement?.classList.contains("hh-chat-native-shell")).toBe(true)
    expect(mount.querySelector("#hh-overview-toggle")?.closest(".chat-header")).not.toBeNull()
    await act(async () => { (mount.querySelector(".chat-header__new-chat") as HTMLButtonElement).click() })
    expect(newChats).toBe(1)
    await act(async () => root.render(createElement(Fixture, { title: "Second conversation" })))
    expect(mount.querySelector(".chat-header__title")?.textContent).toBe("Second conversation")
    expect(mount.querySelector("#primary-host-webview")?.parentElement?.id).toBe("hh-native-primary-content")
    expect(overviewAttached).toBe(1)
    await act(async () => root.unmount())
    expect(overviewReleased).toBe(1)
    expect(closed).toBe(1)
  } finally {
    if (mount.isConnected) mount.remove()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await browser.happyDOM.abort()
  }
})

test("native child waits for the lazy Host outlet, never opening a stale conversation", async () => {
  const browser = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? browser
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name)
        ? (browser[name as "getComputedStyle"] as Function).bind(browser)
        : browser[name as keyof Window] })
  const workspace = browser.document.createElement("div")
  workspace.id = "hh-host-workspace"
  browser.document.body.append(workspace)
  const mount = browser.document.createElement("div")
  workspace.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const opened: string[] = [], closed: string[] = [], errors: unknown[] = []
  Object.defineProperty(browser, "desktopNative", { configurable: true, value: {
    chatSurfaces: {
      async open(request: { surfaceId: string; slotId: string }) {
        expect(browser.document.getElementById(request.slotId)?.isConnected).toBe(true)
        opened.push(request.surfaceId)
      },
      async close(id: string) { closed.push(id) },
    },
  } })
  function Fixture({ id }: { id: string }) {
    useNativeChatSurface({ surfaceId: id, slotId: `content-${id}`,
      conversationId: id, kind: "primary" }, undefined, cause => errors.push(cause))
    return createElement("div", { id: `waiting-${id}` }, "Layout pending")
  }
  const insert = (id: string) => {
    const slot = browser.document.createElement("div")
    slot.id = `content-${id}`
    workspace.append(slot)
    return slot
  }
  try {
    // The App effect has committed, but ConversationSplitLayout is still lazy.
    await act(async () => root.render(createElement(Fixture, { id: "first" })))
    expect(opened).toEqual([])
    expect(errors).toEqual([])
    // A delayed Host outlet is a normal mount, not a native startup failure.
    await act(async () => { insert("first"); await new Promise(resolve => setTimeout(resolve, 35)) })
    expect(opened).toEqual(["first"])
    await act(async () => root.render(createElement(Fixture, { id: "second" })))
    expect(closed).toContain("first")
    expect(opened).toEqual(["first"])
    await act(async () => { insert("second"); await new Promise(resolve => setTimeout(resolve, 35)) })
    expect(opened).toEqual(["first", "second"])
    expect(errors).toEqual([])
    await act(async () => root.unmount())
    expect(closed).toContain("second")
  } finally {
    workspace.remove()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await browser.happyDOM.abort()
  }
})

test("guest Overview reserve follows Host-only 344/0 relay without resizing its viewport", () => {
  const browser = new Window()
  let update: ((pixels: number) => void) | undefined
  let detached = 0
  const root = browser.document.documentElement
  const dispose = installNativeOverviewReserve("primary", callback => {
    update = callback
    callback(344) // Host immediately replays an already-open Overview.
    return () => { detached++ }
  }, root as unknown as HTMLElement)
  expect(root.style.getPropertyValue("--hh-overview-inline-reserve")).toBe("344px")
  update?.(0) // Right Panel opens: Overview overlays the whole chat.
  expect(root.style.getPropertyValue("--hh-overview-inline-reserve")).toBe("0px")
  update?.(344) // Right Panel closes with Overview still open.
  expect(root.style.getPropertyValue("--hh-overview-inline-reserve")).toBe("344px")
  dispose()
  expect(detached).toBe(1)
  expect(root.style.getPropertyValue("--hh-overview-inline-reserve")).toBe("")

  const disposeSidebar = installNativeOverviewReserve("sidebar", callback => {
    callback(344)
    return () => { detached++ }
  }, root as unknown as HTMLElement)
  expect(root.style.getPropertyValue("--hh-overview-inline-reserve")).toBe("0px")
  disposeSidebar()
  expect(detached).toBe(2)
  void browser.happyDOM.abort()
})

test("right-panel sidebar and extension vendor lease distinct guest renderers, never mount Host ChatContainer", async () => {
  const browser = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? browser
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name)
        ? (browser[name as "getComputedStyle"] as Function).bind(browser)
        : browser[name as keyof Window] })
  const workspace = browser.document.createElement("div")
  workspace.id = "hh-host-workspace"
  const panel = browser.document.createElement("div")
  panel.id = "hh-host-panel"
  const sidebarSlot = browser.document.createElement("div")
  sidebarSlot.id = "sidebar-tab-outlet"
  const extensions = browser.document.createElement("div")
  extensions.id = "hh-extension-content"
  const vendorSlot = browser.document.createElement("div")
  vendorSlot.id = "extension-inline-outlet"
  extensions.append(vendorSlot)
  panel.append(sidebarSlot, extensions)
  const mount = browser.document.createElement("main")
  workspace.append(mount, panel)
  browser.document.body.append(workspace)
  const root = createRoot(mount as unknown as HTMLElement)
  type Kind = "sidebar" | "vendor"
  const requests: { kind: Kind; slotId: string; surfaceId: string; conversationId: string }[] = []
  const closed: string[] = []
  let hostChatContainerMounts = 0
  const guestElements = new Map<string, HTMLElement>()
  Object.defineProperty(browser, "desktopNative", { configurable: true, value: { chatSurfaces: {
    async open(request: { kind: Kind; slotId: string; surfaceId: string; conversationId: string }) {
      requests.push(request)
      const slot = browser.document.getElementById(request.slotId)
      expect(slot).not.toBeNull()
      expect(slot!.children).toHaveLength(0)
      expect(panel.contains(slot)).toBe(true)
      if (request.kind === "vendor") expect(extensions.contains(slot)).toBe(true)
      const guest = browser.document.createElement("webview")
      guest.setAttribute("data-kind", request.kind)
      guestElements.set(request.surfaceId, guest)
      slot!.append(guest)
    },
    async close(id: string) {
      closed.push(id)
      guestElements.get(id)?.remove()
    },
  } } })
  function HeavyHostChat() {
    hostChatContainerMounts++
    return createElement("div", { className: "hh-chat-container", id: "wrong-host-app" })
  }
  function Fixture({ kind }: { kind: Kind }) {
    const surfaceId = `native-${kind}`
    return createElement(NativeChatPanel, {
      key: kind,
      request: { kind, surfaceId, conversationId: `conversation-${kind}`,
        slotId: kind === "sidebar" ? sidebarSlot.id : vendorSlot.id },
    }, createElement(HeavyHostChat))
  }
  try {
    await act(async () => root.render(createElement(Fixture, { kind: "sidebar" })))
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      kind: "sidebar", surfaceId: "native-sidebar", conversationId: "conversation-sidebar",
    })
    expect(sidebarSlot.querySelector('webview[data-kind="sidebar"]')).not.toBeNull()
    expect(hostChatContainerMounts).toBe(0)
    await act(async () => root.render(createElement(Fixture, { kind: "vendor" })))
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({
      kind: "vendor", surfaceId: "native-vendor", conversationId: "conversation-vendor",
    })
    expect(closed).toEqual(["native-sidebar"])
    expect(vendorSlot.querySelector('webview[data-kind="vendor"]')).not.toBeNull()
    expect(sidebarSlot.querySelector("webview")).toBeNull()
    expect(hostChatContainerMounts).toBe(0)
    await act(async () => root.render(createElement(Fixture, { kind: "vendor" })))
    expect(vendorSlot.querySelector('webview[data-kind="vendor"]')).not.toBeNull()
    expect(requests).toHaveLength(2)
    await act(async () => root.unmount())
    expect(closed).toEqual(["native-sidebar", "native-vendor"])
    expect(vendorSlot.querySelector("webview")).toBeNull()
    expect(hostChatContainerMounts).toBe(0)
  } finally {
    workspace.remove()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await browser.happyDOM.abort()
  }
})
