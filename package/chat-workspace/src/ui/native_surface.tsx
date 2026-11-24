import { useEffect, useRef } from "react"
import { createPortal } from "react-dom"

export type ChatSurfaceRequest = {
  surfaceId: string
  slotId: string
  conversationId: string
  draftRepositoryPath?: string
  kind: "primary" | "sidebar" | "vendor"
  vendorExtensionId?: string
}

/** Host is the only authority for Overview/right-panel reserve. The guest
 * viewport never changes width: this variable affects its reading column and
 * composer exclusively, so the real transcript scrollbar remains at the edge. */
export function installNativeOverviewReserve(kind: ChatSurfaceRequest["kind"],
  subscribe: ((listener: (pixels: number) => void) => () => void) | undefined,
  root: HTMLElement): () => void {
  const cssProperty = "--hh-overview-inline-reserve"
  const unsubscribe = subscribe?.(pixels => {
    root.style.setProperty(cssProperty, `${kind === "primary" && pixels === 344 ? 344 : 0}px`)
  })
  return () => {
    unsubscribe?.()
    root.style.removeProperty(cssProperty)
  }
}

/** One Host grant, one Electron surface; a stale grant may only close itself. */
export function useNativeChatSurface(request: ChatSurfaceRequest | null,
  onReady?: () => void, onFailure?: (cause: unknown) => void): boolean {
  const callbacks = useRef({ onReady, onFailure })
  callbacks.current = { onReady, onFailure }
  const enabled = !!request && !!window.desktopNative?.chatSurfaces
  useEffect(() => {
    if (!request || !window.desktopNative?.chatSurfaces) return
    const port = window.desktopNative.chatSurfaces
    let disposed = false, opening = false, closeStarted = false
    let frame = 0
    let deadline: ReturnType<typeof setTimeout> | undefined
    const observer = new MutationObserver(() => {
      // React can commit the lazy ConversationSplitLayout after this hook's
      // first effect. Only Host-allocated, connected DOM is a valid native grant.
      if (frame === 0) frame = requestAnimationFrame(() => { frame = 0; openWhenMounted() })
    })
    const fail = (cause: unknown) => {
      if (disposed) return
      callbacks.current.onFailure?.(cause)
    }
    const closeOnce = () => {
      if (closeStarted) return
      closeStarted = true
      void port.close(request.surfaceId).catch(cause => callbacks.current.onFailure?.(cause))
    }
    const openWhenMounted = () => {
      if (disposed || opening) return
      const slot = document.getElementById(request.slotId)
      const workspace = document.getElementById("hh-host-workspace")
      const extensions = document.getElementById("hh-extension-content")
      if (!slot?.isConnected || !(workspace?.contains(slot) || extensions?.contains(slot))
        || request.kind === "vendor" && !extensions?.contains(slot)) return
      opening = true
      observer.disconnect()
      if (deadline) clearTimeout(deadline)
      if (frame) cancelAnimationFrame(frame)
      void port.open(request).then(() => {
        if (disposed) closeOnce()
        else callbacks.current.onReady?.()
      }).catch(fail)
    }
    // The panel slot is supplied by Host, while the nested native outlet is
    // created asynchronously by Chat Workspace. A transient absence is not an
    // Electron failure and must never trigger a Host ChatContainer renderer.
    deadline = setTimeout(() => {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      if (!opening) fail(new Error(`Host conversation outlet was not mounted: ${request.slotId}`))
    }, 15000)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    openWhenMounted()
    return () => {
      disposed = true
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      if (deadline) clearTimeout(deadline)
      if (opening) closeOnce()
    }
  }, [request?.surfaceId, request?.slotId, request?.conversationId, request?.kind, request?.draftRepositoryPath,
    request?.vendorExtensionId])
  // A native mounting error is surfaced through the error banner, NEVER by
  // replacing the isolated viewport with a Host React ChatContainer.
  return enabled
}

/** React owns only an empty geometry slot. The actual conversation renderer
 * ALWAYS belongs to a native WebContentsView, including on load failure. */
export function NativeChatPanel({ request, onFailure }: {
  request: ChatSurfaceRequest
  onFailure?: (cause: unknown) => void
}) {
  const slotId = `hh-native-chat-inner-${request.surfaceId}`
  useNativeChatSurface({ ...request, slotId }, undefined, onFailure)
  const outlet = document.getElementById(request.slotId)
  return outlet ? createPortal(<div className="hh-native-chat-embed">
    <div className="hh-native-chat-embed-content" id={slotId}/>
  </div>, outlet, request.surfaceId) : null
}
