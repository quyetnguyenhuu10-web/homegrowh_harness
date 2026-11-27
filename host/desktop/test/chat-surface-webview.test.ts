import { expect, test } from "bun:test"
import { Window } from "happy-dom"
import { chatWebviewReserve, chatWebviewSlot,
  createChatSurfaceWebviewOwner, nativeFrameInterior } from "../../renderer/src/chat_surface_webview.owner.js"

test("Demo B native view stays inside original Host borders at fractional DPI", () => {
  const guest = { left:338, top:88.8, right:1315.2, bottom:811.2 }
  const frame = { left:332, top:44, right:1316, bottom:812 }
  const noPanel = nativeFrameInterior(guest,frame,{right:0.8,bottom:0.8,
    bottomRightRadius:16,bottomLeftRadius:0},1.25)
  expect(noPanel.x).toBe(338)
  expect(noPanel.y).toBe(88.8)
  expect(noPanel.width).toBeCloseTo(976.4,4)
  expect(noPanel.height).toBeCloseTo(721.6,4)
  expect(noPanel.borderRadius).toBe(16)
  // Right panel opens: center no longer has a painted right border.
  // The native view may reach the real split boundary, but still never
  // paints across the Host-owned bottom stroke.
  const opened = nativeFrameInterior({ ...guest,right:836 },{ ...frame,right:836 },{
    right:0,bottom:0.8,bottomRightRadius:0,bottomLeftRadius:0 },1.25)
  expect(opened.width).toBe(498)
  expect(opened.height).toBeCloseTo(721.6,4)
  expect(opened.borderRadius).toBe(0)
  // The right panel owns the middle border when docked. The primary
  // WebContentsView must not draw over its border-left pixel.
  const docked = nativeFrameInterior({ ...guest, right:836 },
    { ...frame, right:836 }, { right:0.8,bottom:0.8,
      bottomRightRadius:0,bottomLeftRadius:0 },1.25)
  expect(docked.width).toBeCloseTo(496.4,4)
  expect(docked.x+docked.width).toBeCloseTo(834.4,4)
  // A secondary native renderer cannot cover the same left border from
  // inside the Right Panel, even if the measured content slot touches it.
  const rightGuest = nativeFrameInterior({left:836,top:100,right:1200,bottom:700},
    {left:836,top:44,right:1201,bottom:701},
    {left:0.8,top:0.8,right:0.8,bottom:0.8,
      bottomRightRadius:16,bottomLeftRadius:0},1.25)
  expect(rightGuest.x).toBeCloseTo(836.8,4)
  expect(rightGuest.width).toBeCloseTo(362.6,4)
  // Main's integer-DIP bounds must terminate BEFORE the physical Host
  // border pixel, not at the same pixel after 125% OS-scale rounding.
  expect(Math.floor(noPanel.x + noPanel.width)).toBeLessThan(
    Math.floor(frame.right - 0.8))
  const withoutFrame = nativeFrameInterior(guest,frame,{
    right:0,bottom:0,bottomRightRadius:0,bottomLeftRadius:0 },1.25)
  expect(withoutFrame.width).toBeCloseTo(977.2,4)
  expect(withoutFrame.height).toBeCloseTo(722.4,4)
})

type NativeFrame = FrameRequestCallback
const setup = () => {
  const dom = new Window()
  const saved = new Map<string, PropertyDescriptor | undefined>()
  const setGlobal = (name: string, value: unknown) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, value })
  }
  const frames = new Map<number, NativeFrame>()
  const observers: { node: Element; callback: () => void; subtree: boolean }[] = []
  let nextFrame = 0
  class FakeObserver {
    private callback: () => void
    constructor(callback: () => void) { this.callback = callback }
    observe(node: Element, options?: { subtree?: boolean }) {
      observers.push({ node, callback: this.callback, subtree: options?.subtree ?? false })
    }
    disconnect() {
      for (let i = observers.length - 1; i >= 0; i--) {
        if (observers[i]?.callback === this.callback) observers.splice(i, 1)
      }
    }
  }
  setGlobal("window", dom)
  setGlobal("document", dom.document)
  setGlobal("getComputedStyle", dom.getComputedStyle.bind(dom))
  setGlobal("ResizeObserver", FakeObserver)
  setGlobal("MutationObserver", FakeObserver)
  setGlobal("requestAnimationFrame", (callback: NativeFrame) => {
    const id = ++nextFrame
    frames.set(id, callback)
    return id
  })
  setGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
  dom.document.body.innerHTML = `
    <main id="hh-host-workspace">
      <section id="hh-host-workspace-chat" style="position:relative;visibility:visible">
        <div class="hh-chat-container" style="position:relative;visibility:visible">
          <header class="chat-header" style="height:52px">Conversation title
            <span id="hh-host-overview-anchor" data-host-overview-anchor></span>
          </header>
          <div id="slot" style="visibility:visible"></div>
          <section id="hh-overview-panel" hidden></section>
        </div>
      </section>
    </main>
    <aside id="hh-host-panel" data-shell-open="false"></aside>`
  const tick = () => {
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach(callback => callback(0))
  }
  const notify = (node: Element) => {
    observers.filter(observer => observer.node === node).forEach(observer => observer.callback())
  }
  const restore = async () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
  return { dom, tick, notify, restore, observers, frames }
}

test("Demo B native geometry follows true outlet; Host keeps Overview semantics", async () => {
  const { dom, tick, notify, restore, observers } = setup()
  try {
    const slot = dom.document.getElementById("slot")!
    const host = dom.document.getElementById("hh-host-workspace-chat")!
    const chat = dom.document.querySelector<HTMLElement>(".hh-chat-container")!
    const popup = dom.document.getElementById("hh-overview-panel")!
    const panel = dom.document.getElementById("hh-host-panel")!
    const descriptor = { surfaceId: "primary-s1", slotId: "slot",
      conversationId: "c1", kind: "primary" as const }
    Object.defineProperty(host, "getBoundingClientRect", { value: () => ({
      left: 200, top: 100, width: 800, height: 600,
    }) })
    Object.defineProperty(slot, "getBoundingClientRect", { value: () => ({
      left: 220.5, top: 144.25, width: 779.5, height: 555.75,
    }) })
    expect(chatWebviewSlot(descriptor)).toEqual({ slot, host })
    expect(chatWebviewReserve(descriptor, slot)).toBe(0)
    const reserves: number[] = []
    const geometries: { x:number; y:number; width:number; height:number; visible:boolean }[] = []
    let acknowledgeRelease!: () => void
    const pendingRelease = new Promise<void>(resolve => { acknowledgeRelease = resolve })
    const workspaceFrame = dom.document.createElement("section")
    workspaceFrame.id = "hh-host-workspace-frame"
    workspaceFrame.dataset.applicationView = "home"
    dom.document.body.append(workspaceFrame)
    const owner = createChatSurfaceWebviewOwner({
      allocate: async () => ({ src: "http://127.0.0.1:4000/ui.html?hh_chat_surface=token",
        partition: "chat-surface-token" }),
      awaitReady: async () => {},
      release: async () => pendingRelease,
      overviewReserve: async (_surface, reserve) => { reserves.push(reserve) },
      geometry: async (_surface, rect) => { geometries.push(rect) },
    })
    try {
      const opening = owner.open(descriptor)
      await opening
      tick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(host.querySelector("webview")).toBeNull()
      expect(geometries.at(-1)).toEqual({ x:220.5, y:144.25,
        width:779.5, height:555.75, borderRadius:0, visible:true })
      expect(reserves).toEqual([0])
      expect(observers.every(observer => observer.subtree === false)).toBe(true)
      expect(chat.querySelector("#hh-host-overview-anchor")).not.toBeNull()
      expect(chat.querySelector("#hh-overview-panel")).toBe(popup)

      // Native WebContentsView ignores DOM z-index. A sibling application tab
      // must hide even a visible chat slot, then restore it without remounting.
      workspaceFrame.dataset.applicationView = "personalization"
      notify(workspaceFrame)
      tick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(geometries.at(-1)?.visible).toBe(false)
      workspaceFrame.dataset.applicationView = "home"
      notify(workspaceFrame)
      tick()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(geometries.at(-1)?.visible).toBe(true)

      popup.hidden = false
      chat.dataset.hostOverviewOpen = "true"
      notify(chat)
      tick()
      expect(reserves).toEqual([0, 344])
      expect(geometries.at(-1)?.width).toBe(779.5)
      panel.dataset.shellOpen = "true"
      notify(panel)
      tick()
      expect(reserves).toEqual([0, 344, 0])
      panel.dataset.shellOpen = "false"
      notify(panel)
      tick()
      expect(reserves.at(-1)).toBe(344)

      // React destroys its measured slot, but native guest remains owned by
      // Electron main until the async release is acknowledged.
      slot.remove()
      notify(chat)
      const closing = owner.close("primary-s1")
      await Promise.resolve()
      expect(geometries.at(-1)?.width).toBe(779.5)
      acknowledgeRelease()
      await closing
      expect(geometries.at(-1)?.width).toBe(779.5)
      expect(chat.querySelector("#hh-overview-panel")).toBe(popup)
    } finally { owner.dispose() }
  } finally { await restore() }
})

test("Chat Surface rejects non-Host and nonempty Chat Workspace outlet", async () => {
  const { dom, restore } = setup()
  try {
    const descriptor = { surfaceId: "s", slotId: "slot",
      conversationId: "c1", kind: "primary" as const }
    const slot = dom.document.getElementById("slot")!
    slot.innerHTML = "<div>React placeholder</div>"
    expect(() => chatWebviewSlot(descriptor)).toThrow(/empty/)
    slot.replaceChildren()
    const malicious = dom.document.createElement("section")
    malicious.id = "malicious"
    dom.document.body.append(malicious)
    expect(() => chatWebviewSlot({ ...descriptor, slotId: "malicious" }))
      .toThrow(/Host-owned/)
  } finally { await restore() }
})

test("sidebar and vendor WebContentsViews hide below personalization and sibling extension tabs", async () => {
  const { dom, tick, notify, restore } = setup()
  try {
    const panel = dom.document.getElementById("hh-host-panel")!
    panel.style.visibility = "visible"
    const frame = dom.document.createElement("section")
    frame.id = "hh-host-workspace-frame"
    frame.dataset.applicationView = "home"
    dom.document.body.append(frame)
    const extension = dom.document.createElement("section")
    extension.id = "hh-extension-content"
    extension.style.visibility = "visible"
    panel.append(extension)
    const overlay = dom.document.createElement("div")
    overlay.id = "extension-customization"
    panel.append(overlay)
    let overlayVisible = false
    let activeSlot: HTMLElement | null = null
    Object.defineProperty(dom.document, "elementFromPoint", {
      configurable: true, value: () => overlayVisible ? overlay : activeSlot,
    })
    for (const kind of ["sidebar", "vendor"] as const) {
      const slot = dom.document.createElement("div")
      slot.id = `slot-${kind}`
      slot.style.visibility = "visible"
      ;(kind === "vendor" ? extension : panel).append(slot)
      activeSlot = slot
      Object.defineProperty(slot, "getBoundingClientRect", { value: () => ({
        left: 230, top: 100, width: 570, height: 420,
        right: 800, bottom: 520,
      }) })
      const positions: { visible: boolean }[] = []
      const owner = createChatSurfaceWebviewOwner({
        allocate: async () => ({ src: "http://127.0.0.1:4000/native", partition: "native-child" }),
        awaitReady: async () => {},
        release: async () => {},
        geometry: async (_id, rect) => { positions.push(rect) },
        overviewReserve: async () => {},
      })
      const surfaceId = `native-${kind}`
      try {
        await owner.open({ surfaceId, slotId: slot.id, conversationId: kind, kind })
        const check = async (shown: boolean) => {
          tick()
          await new Promise(resolve => setTimeout(resolve, 0))
          expect(positions.at(-1)?.visible).toBe(shown)
        }
        await check(true)
        overlayVisible = true
        notify(extension)
        await check(false)
        overlayVisible = false
        notify(extension)
        await check(true)
        frame.dataset.applicationView = "personalization"
        notify(frame)
        await check(false)
        frame.dataset.applicationView = "home"
        notify(frame)
        await check(true)
        await owner.close(surfaceId)
      } finally { owner.dispose(); slot.remove() }
    }
  } finally { await restore() }
})

test("native update modal does not hide or remount either native Chat Surface", async () => {
  const { dom, tick, restore } = setup()
  try {
    const popup = dom.document.createElement("section")
    popup.id = "hh-host-update-popup"
    popup.hidden = true
    dom.document.body.append(popup)
    const panel = dom.document.getElementById("hh-host-panel")!
    panel.style.visibility = "visible"
    const sidebarSlot = dom.document.createElement("div")
    sidebarSlot.id = "sidebar-slot"
    sidebarSlot.style.visibility = "visible"
    panel.append(sidebarSlot)
    const primarySlot = dom.document.getElementById("slot")!
    for (const slot of [primarySlot, sidebarSlot]) {
      Object.defineProperty(slot, "getBoundingClientRect", {
        value: () => ({ left:200, top:100, right:900, bottom:700,
          width:700, height:600 }),
      })
    }
    const seen = new Map<string, boolean[]>()
    const owner = createChatSurfaceWebviewOwner({
      allocate: async () => ({ src:"http://127.0.0.1/native", partition:"native-test" }),
      awaitReady: async () => {},
      release: async () => {},
      overviewReserve: async () => {},
      geometry: async (id, rect) => {
        const entries = seen.get(id) ?? []
        entries.push(rect.visible)
        seen.set(id, entries)
      },
    })
    try {
      await owner.open({ kind:"primary", surfaceId:"center", slotId:"slot", conversationId:"a" })
      await owner.open({ kind:"sidebar", surfaceId:"right", slotId:"sidebar-slot", conversationId:"b" })
      const sync = async () => {
        tick()
        await new Promise(resolve => setTimeout(resolve, 0))
        return ["center", "right"].map(id => seen.get(id)?.at(-1))
      }
      expect(await sync()).toEqual([true, true])
      // The modal is a separate native child BrowserWindow layered above
      // these guests. The primary and Right Panel remain live and visible.
      popup.hidden = false
      expect(await sync()).toEqual([true, true])
      popup.hidden = true
      expect(await sync()).toEqual([true, true])
      expect(seen.get("center")?.at(-1)).toBe(true)
      expect(seen.get("right")?.at(-1)).toBe(true)
    } finally {
      await owner.close("center")
      await owner.close("right")
      owner.dispose()
    }
  } finally { await restore() }
})

test("right-anchored extension opening skips stale narrow geometry while IPC is busy", async () => {
  const { dom, tick, notify, restore } = setup()
  try {
    const panel = dom.document.getElementById("hh-host-panel")!
    panel.style.visibility = "visible"
    const extension = dom.document.createElement("section")
    extension.id = "hh-extension-content"
    extension.style.visibility = "visible"
    panel.append(extension)
    const slot = dom.document.createElement("div")
    slot.id = "extension-chat-slot"
    slot.style.visibility = "visible"
    extension.append(slot)
    let left = 700
    Object.defineProperty(slot, "getBoundingClientRect", { value: () => ({
      left, top: 100, right: 1000, bottom: 600, width: 1000 - left, height: 500,
    }) })
    let hold = false, unblock: (() => void) | null = null
    const geometries: { x: number; width: number; visible: boolean }[] = []
    const owner = createChatSurfaceWebviewOwner({
      allocate: async () => ({ src: "http://127.0.0.1/native", partition: "native-test" }),
      awaitReady: async () => {},
      release: async () => {},
      overviewReserve: async () => {},
      geometry: async (_surface, rect) => {
        geometries.push(rect)
        if (hold) await new Promise<void>(resolve => { unblock = resolve })
      },
    })
    try {
      await owner.open({ surfaceId: "vendor-test", slotId: slot.id,
        conversationId: "c", kind: "vendor" })
      await Promise.resolve()
      const before = geometries.length
      hold = true
      // Mimic three CSS-transition frames, faster than native IPC can apply
      // a single setBounds. The RIGHT boundary never moves.
      for (const nextLeft of [675, 625, 520]) {
        left = nextLeft
        notify(slot)
        tick()
      }
      expect(geometries.length).toBe(before + 1)
      expect(geometries.at(-1)?.x).toBe(675)
      expect(geometries.at(-1)?.width).toBe(325)
      hold = false
      unblock?.()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(geometries.length).toBe(before + 2)
      expect(geometries.at(-1)?.x).toBe(520)
      expect(geometries.at(-1)?.width).toBe(480)
      expect(geometries.every(rect => rect.x + rect.width === 1000)).toBe(true)
    } finally { await owner.close("vendor-test"); owner.dispose() }
  } finally { await restore() }
})

test("animated Right Panel never exposes partial-width guest; dragging still resizes live", async () => {
  const { dom, tick, notify, restore } = setup()
  try {
    const shell = dom.document.createElement("div")
    shell.id = "hh-host-shell"
    dom.document.body.append(shell)
    const panel = dom.document.getElementById("hh-host-panel")!
    shell.append(panel)
    panel.dataset.shellOpen = "true"
    panel.style.visibility = "visible"
    panel.style.setProperty("--hh-right-panel-content-width", "480px")
    let panelWidth = 48
    Object.defineProperty(panel, "getBoundingClientRect", { value: () => ({
      left: 1000 - panelWidth, top: 0, right: 1000, bottom: 700,
      width: panelWidth, height: 700,
    }) })
    const extension = dom.document.createElement("div")
    extension.id = "hh-extension-content"
    panel.append(extension)
    const slot = dom.document.createElement("div")
    slot.id = "vendor-slot"
    slot.style.visibility = "visible"
    extension.append(slot)
    Object.defineProperty(slot, "getBoundingClientRect", { value: () => ({
      left: 1000 - panelWidth, top: 80, right: 1000, bottom: 600,
      width: panelWidth, height: 520,
    }) })
    const geometries: { x: number; width: number; visible: boolean }[] = []
    const owner = createChatSurfaceWebviewOwner({
      allocate: async () => ({ src: "http://127.0.0.1/native", partition: "native-test" }),
      awaitReady: async () => {}, release: async () => {}, overviewReserve: async () => {},
      geometry: async (_surface, rect) => { geometries.push(rect) },
    })
    try {
      await owner.open({ kind: "vendor", surfaceId: "vendor-reveal", slotId: "vendor-slot",
        conversationId: "c" })
      const initialGeometryCount = geometries.length
      expect(geometries[0]).toMatchObject({ x: 520, width: 480, visible: false })
      const flush = async () => { notify(panel); tick(); await new Promise(resolve => setTimeout(resolve, 0)) }
      await flush()
      for (const width of [120, 260, 440]) {
        panelWidth = width
        await flush()
      }
      expect(geometries.some(rect => rect.visible)).toBe(false)
      expect(geometries).toHaveLength(initialGeometryCount)
      expect(geometries.every(rect => rect.x + rect.width === 1000)).toBe(true)
      panelWidth = 480
      await flush()
      expect(geometries.at(-1)).toMatchObject({ x: 520, width: 480, visible: true })
      expect(geometries.filter(rect => rect.visible)).toHaveLength(1)
      // The user's manual splitter gesture is not an opening animation.
      shell.dataset.panelResizing = "true"
      panelWidth = 340
      await flush()
      expect(geometries.at(-1)).toMatchObject({ x: 660, width: 340, visible: true })
      expect(geometries.every(rect => rect.x + rect.width === 1000)).toBe(true)
    } finally { await owner.close("vendor-reveal"); owner.dispose() }
  } finally { await restore() }
})
