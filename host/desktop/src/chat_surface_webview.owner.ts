import type { ChatSurfaceDescriptor, ChatSurfacePort } from "@hh/desktop-protocol/types"

type Transport = {
  allocate(descriptor: ChatSurfaceDescriptor): Promise<{ src: string; partition: string }>
  awaitReady(surfaceId: string): Promise<void>
  release(surfaceId: string): Promise<void>
  geometry(surfaceId: string, rect: {
    x: number; y: number; width: number; height: number; visible: boolean
    borderRadius?: number
  }): Promise<void>
  overviewReserve(surfaceId: string, pixels: 0 | 344): Promise<void>
}

/** Port retained for the existing Chat Workspace contract; the actual
 * renderer is a native WebContentsView owned by Electron MAIN, as in Demo B.
 * This preload owns only inexpensive measurements of Host-granted DOM slots.
 * No webview elements or ChatContainer React trees exist in the Host. */
export function chatWebviewSlot(descriptor: ChatSurfaceDescriptor): {
  slot: HTMLElement; host: HTMLElement
} {
  const slot = document.getElementById(descriptor.slotId)
  const workspace = document.getElementById("hh-host-workspace-chat")
  const panel = document.getElementById("hh-host-panel")
  const extensions = document.getElementById("hh-extension-content")
  const host = descriptor.kind === "primary" ? workspace : panel
  if (!slot?.isConnected || !host?.isConnected || !host.contains(slot)
    || descriptor.kind === "vendor" && !extensions?.contains(slot)
    || descriptor.kind === "primary" && !document.getElementById("hh-host-workspace")?.contains(host))
    throw new Error("Chat Surface requires a live Host-owned conversation outlet")
  if (slot.childElementCount !== 0 || slot.textContent?.trim())
    throw new Error("Chat Surface requires an empty conversation viewport from Chat Workspace")
  return { slot, host }
}

export function chatWebviewReserve(descriptor: ChatSurfaceDescriptor, slot: HTMLElement): 0 | 344 {
  if (descriptor.kind !== "primary") return 0
  const popup = document.getElementById("hh-overview-panel")
  const chat = slot.closest<HTMLElement>(".hh-chat-container")
  const right = document.getElementById("hh-host-panel")
  return popup && !popup.hidden && chat?.dataset.hostOverviewOpen === "true"
    && right?.dataset.shellOpen !== "true" ? 344 : 0
}

function visible(slot: HTMLElement, host: HTMLElement): boolean {
  // A native view is ABOVE all Host DOM, irrespective of CSS z-index.
  // Personalization/MCP must hide both center and extension/sidebar guests;
  // a docked guest is not a descendant of the workspace application frame.
  const frame = document.getElementById("hh-host-workspace-frame")
  if (frame && frame.dataset.applicationView !== "home") return false
  if (!slot.isConnected || slot.closest("[hidden],[inert],[aria-hidden='true']")) return false
  for (let node: HTMLElement | null = slot; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === "none" || style.visibility !== "visible") return false
    if (node === host) break
  }
  const r = slot.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return false
  // A vendor's account/personalization tab can be a SIBLING overlay, not an
  // ancestor. Hit-test the Host DOM below native content: when all samples
  // belong to another owner, hiding the native view lets that tab paint.
  if (typeof document.elementFromPoint === "function") {
    const samples = [[.15,.15],[.5,.5],[.85,.85]] as const
    const blocked = samples.every(([fx, fy]) => {
      const x = r.left + r.width * fx, y = r.top + r.height * fy
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false
      const hit = document.elementFromPoint(x, y)
      return hit !== null && hit !== slot && !slot.contains(hit)
    })
    if (blocked) return false
  }
  return true
}

type RectEdges = { left: number; top: number; right: number; bottom: number }

/** The parent Host frame paints its physical borders, not Chat Workspace.
 * Chromium's native compositor cannot inherit CSS overflow/border radius.
 * Derive a guest's actual interior from that Host frame and reserve one
 * device pixel for the original edge's antialiasing at fractional DPI.
 * This never shrinks the chat to accommodate Overview; its reading column
 * remains an entirely separate concern inside the renderer. */
export function nativeFrameInterior(
  slot: RectEdges, frame: RectEdges,
  stroke: {
    left?: number; top?: number; right: number; bottom: number
    bottomRightRadius: number; bottomLeftRadius: number
  },
  devicePixelRatio: number,
) {
  const pixel = 1 / Math.max(1, devicePixelRatio)
  // The RIGHT panel's left border and the center panel's right edge share
  // one physical boundary. Native views paint ABOVE both DOM borders, so
  // reserve their original stroke on BOTH sides of the boundary.
  // Main rounds left/top up and right/bottom down to device-independent
  // integers. Do not add an arbitrary extra CSS margin: it creates the
  // black strip visible beside the original splitter.
  const left = stroke.left && slot.left <= frame.left + stroke.left + pixel / 2
    ? Math.max(slot.left, frame.left + stroke.left) : slot.left
  const top = stroke.top && slot.top <= frame.top + stroke.top + pixel / 2
    ? Math.max(slot.top, frame.top + stroke.top) : slot.top
  let right = slot.right, bottom = slot.bottom
  if (stroke.right > 0 && slot.right >= frame.right - stroke.right - pixel / 2)
    // Electron rounds WebContentsView bounds to integer DIPs, then its
    // compositor rounds again at Windows fractional display scale. Reserve
    // one REAL device pixel of the original Host background next to its
    // stroke, or native pixels can overwrite that stroke even though the
    // CSS rectangles do not overlap.
    right = Math.min(right, frame.right - stroke.right - pixel)
  if (stroke.bottom > 0 && slot.bottom >= frame.bottom - stroke.bottom - pixel / 2)
    bottom = Math.min(bottom, frame.bottom - stroke.bottom - pixel)
  return {
    x: left, y: top,
    width: Math.max(0, right - left), height: Math.max(0, bottom - top),
    borderRadius: Math.max(stroke.bottomRightRadius, stroke.bottomLeftRadius),
  }
}

export function measuredNativeFrame(slot: HTMLElement) {
  const box = slot.getBoundingClientRect()
  const frame = slot.closest<HTMLElement>(".hh-chat-pane, .hh-right-panel-slot")
  if (!frame) return { x:box.left, y:box.top, width:box.width, height:box.height,
    borderRadius:0 }
  const style = getComputedStyle(frame)
  const px = (value: string) => Math.max(0, Number.parseFloat(value) || 0)
  // When the Right Panel is open it paints the shared vertical border, not
  // the center chat pane. Account for that exact real Host border while
  // allocating the primary native view, so it cannot cover the stroke.
  const adjacent = frame.classList.contains("hh-chat-pane")
    ? document.getElementById("hh-host-panel") : null
  const adjacentLeft = adjacent?.dataset.shellOpen === "true"
    ? px(getComputedStyle(adjacent).borderLeftWidth) : 0
  return nativeFrameInterior(box, frame.getBoundingClientRect(), {
    left:px(style.borderLeftWidth), top:px(style.borderTopWidth),
    right:Math.max(px(style.borderRightWidth), adjacentLeft),
    bottom:px(style.borderBottomWidth),
    bottomRightRadius:px(style.borderBottomRightRadius),
    bottomLeftRadius:px(style.borderBottomLeftRadius),
  }, window.devicePixelRatio || 1)
}

/** Right Panel reveals its final-width extension by animating a clipped Host
 * outlet. Native WebContentsViews are NOT clipped by that DOM outlet: sending
 * partial-width bounds makes the guest reflow late, after the panel has already
 * reached the next animation frame. Do not show its native layer until the
 * outlet has reached the width which Host allocated for the content.
 * Pointer resizing bypasses this hold because its width is intentional. */
function rightPanelRevealPending(slot: HTMLElement): { x: number; width: number } | null {
  const panel = slot.closest<HTMLElement>("#hh-host-panel")
  if (!panel || panel.dataset.shellOpen !== "true") return null
  const shell = panel.closest<HTMLElement>("#hh-host-shell")
  if (shell?.dataset.panelResizing === "true") return null
  const allocated = Number.parseFloat(getComputedStyle(panel)
    .getPropertyValue("--hh-right-panel-content-width"))
  if (!Number.isFinite(allocated) || allocated <= 0) return null
  const current = panel.getBoundingClientRect()
  if (current.width >= allocated - 1) return null
  // The panel's RIGHT edge is stationary throughout the reveal. Pre-size its
  // hidden native child to the FINAL width now, instead of waiting until the
  // end of the CSS transition to start a costly guest layout at full width.
  const right = current.right
  const embed = slot.closest<HTMLElement>(".hh-native-chat-embed")
  const inset = embed ? Math.max(0, Number.parseFloat(getComputedStyle(embed).paddingLeft) || 0) : 0
  const width = Math.max(1, allocated - inset)
  return { x: right - width, width }
}

/** Native geometry follows layout, never a render loop or a React Portal.
 * Update only when the measured rectangle/visibility actually changes. */
export function createChatSurfaceWebviewOwner(transport: Transport):
  ChatSurfacePort & { dispose(): void } {
  const leases = new Map<string, { close(): Promise<void> }>()
  let disposed = false
  const api: ChatSurfacePort & { dispose(): void } = {
    async open(descriptor) {
      if (disposed) throw new Error("Chat Surface geometry owner disposed")
      if (leases.has(descriptor.surfaceId)) throw new Error("Duplicate Chat Surface")
      const { slot, host } = chatWebviewSlot(descriptor)
      let closed = false, frame = 0, ready = false, previous = ""
      let lastReserve: 0 | 344 | undefined
      let allocation: Promise<unknown> = Promise.resolve()
      type Geometry = Parameters<Transport["geometry"]>[1]
      let pendingGeometry: Geometry | null = null
      let sendingGeometry = false
      let queue: Promise<void> = Promise.resolve()
      const flushGeometry = () => {
        if (sendingGeometry || closed) return
        sendingGeometry = true
        queue = (async () => {
          try {
            while (!closed && pendingGeometry) {
              const rect = pendingGeometry
              pendingGeometry = null
              // Electron may acknowledge a native setBounds several animation
              // frames later. Never enqueue every intermediate narrow width:
              // one in-flight IPC plus the latest rectangle is sufficient.
              try { await transport.geometry(descriptor.surfaceId, rect) }
              catch { /* The next measurement/close is authoritative. */ }
            }
          } finally { sendingGeometry = false }
        })()
      }
      const send = () => {
        frame = 0
        if (closed) return
        if (!slot.isConnected) { void api.close(descriptor.surfaceId).catch(() => undefined); return }
        const box = measuredNativeFrame(slot)
        const reveal = rightPanelRevealPending(slot)
        const revealing = reveal !== null
        const shown = ready && !revealing && visible(slot, host)
        const rect = { ...box, ...(reveal ?? {}), visible:shown }
        // A single hidden state during reveal, not a stream of narrowing and
        // widening guest viewport sizes. The first visible update is full-width.
        const fingerprint = revealing ? "right-panel-revealing"
          : [rect.x, rect.y, rect.width, rect.height, rect.borderRadius, shown].join(",")
        if (fingerprint !== previous) {
          previous = fingerprint
          // Coalesce rapid ResizeObserver/transition frames. Preserve right
          // alignment without replaying outdated narrow guest viewports after
          // the Host's right-anchored panel has already expanded.
          pendingGeometry = rect
          flushGeometry()
        }
        if (descriptor.kind === "primary") {
          const reserve = chatWebviewReserve(descriptor, slot)
          if (reserve !== lastReserve) {
            lastReserve = reserve
            void transport.overviewReserve(descriptor.surfaceId, reserve).catch(() => undefined)
          }
        }
      }
      const schedule = () => { if (!closed && !frame) frame = requestAnimationFrame(send) }
      const resize = new ResizeObserver(schedule)
      const mutation = new MutationObserver(schedule)
      const observed = new Set<HTMLElement>()
      for (let node: HTMLElement | null = slot; node; node = node.parentElement) {
        resize.observe(node)
        if (!observed.has(node)) {
          mutation.observe(node, { attributes:true, childList:node!==slot,
            attributeFilter:["hidden","inert","aria-hidden","style","class",
              "data-host-overview-open","data-shell-open","data-application-view"] })
          observed.add(node)
        }
        if (node === host) break
      }
      const right = document.getElementById("hh-host-panel")
      if (descriptor.kind === "primary" && right && !observed.has(right))
        mutation.observe(right,{attributes:true,attributeFilter:["data-shell-open"]})
      // The application view, sidebar tab selection and vendor account view
      // may be outside the slot's ancestor chain. Observe those owners too.
      const external = ["hh-host-workspace-frame", "hh-extension-content",
        "hh-extension-view", "hh-host-workspace-application"]
      for (const id of external) {
        const element = document.getElementById(id)
        if (element && !observed.has(element)) {
          mutation.observe(element, { attributes:true, childList:true,
            attributeFilter:["hidden","inert","aria-hidden","style","class","data-application-view"] })
          observed.add(element)
        }
      }
      const events = ["resize","scroll","transitionrun","transitionend","animationend",
        "hh:host-overlay-state","hh:extension-view-changed"] as const
      for (const event of events) window.addEventListener(event, schedule, true)
      const cleanup = () => {
        if (frame) cancelAnimationFrame(frame)
        resize.disconnect()
        mutation.disconnect()
        for (const event of events) window.removeEventListener(event, schedule, true)
      }
      const close = async () => {
        if (closed) return
        closed = true
        pendingGeometry = null
        leases.delete(descriptor.surfaceId)
        cleanup()
        try { await allocation.catch(() => undefined); await queue.catch(() => undefined) }
        finally { await transport.release(descriptor.surfaceId) }
      }
      leases.set(descriptor.surfaceId, { close })
      try {
        allocation = transport.allocate(descriptor)
        await allocation
        if (closed) return
        // The native child is already loading independently of the Host.
        // Publish the true slot geometry BEFORE awaiting its ready signal.
        send()
        await transport.awaitReady(descriptor.surfaceId)
        if (closed) return
        ready = true
        previous = ""
        send()
      } catch (cause) {
        if (!closed) { try { await close() } catch { /* preserve opening error */ } }
        throw cause
      }
    },
    close(surfaceId) { return leases.get(surfaceId)?.close() ?? Promise.resolve() },
    dispose() {
      disposed = true
      for (const lease of [...leases.values()]) void lease.close().catch(() => undefined)
    },
  }
  return api
}
