import type { ChatUISnapshot, ChatUIEvent } from "@hh/desktop-protocol/types"
/** Scoped Chat Workspace renderer inside Host-owned DOM webview: no Host panel,
 * navigation, extension controls or unrestricted Node APIs are exposed. */
import { contextBridge, ipcRenderer } from "electron"
import { INLINE_CLIPBOARD_CHARS, copyTextWithChunks } from "../../renderer/src/clipboard_stream.shared_leaf.js"
import type { ChatSurfaceDescriptor, ChatSurfaceNavigationIntent, Result, ProtocolError } from "@hh/desktop-protocol/types"

/** The real Electron preload Public entry injects the canonical error owner.
 * This child owns its IPC listeners, opaque ContextBridge and release ACK,
 * but cannot independently import an application-wide runtime Public. */
export function installChatSurfacePreload(
  normalize_error: (cause: unknown, context: { source: string; operation: string }) => ProtocolError,
): void {

let uiSnapshots: ChatUISnapshot[] = []
const uiListeners = new Set<(values: ChatUISnapshot[]) => void>()
ipcRenderer.on("desktop:chat-surface-ui-state", (_event, values: ChatUISnapshot[]) => {
  uiSnapshots = values
  for (const listener of uiListeners) listener(values)
})
let beforeClose: (() => Promise<void> | void) | null = null
let overviewReserve: 0 | 344 = 0
const overviewListeners = new Set<(pixels: number) => void>()
type OverviewPresentation = { visible: boolean; html: string }
let overviewPresentation: OverviewPresentation = { visible: false, html: "" }
const presentationListeners = new Set<(value: OverviewPresentation) => void>()
ipcRenderer.on("desktop:chat-surface-overview-reserve", (_event, pixels: unknown) => {
  if (pixels !== 0 && pixels !== 344) return
  overviewReserve = pixels
  for (const listener of overviewListeners) listener(pixels)
})
ipcRenderer.on("desktop:chat-surface-overview-present", (_event, value: unknown) => {
  if (!value || typeof value !== "object") return
  const candidate = value as Record<string, unknown>
  if (typeof candidate.visible !== "boolean" || typeof candidate.html !== "string"
    || candidate.html.length > 192 * 1024) return
  overviewPresentation = { visible: candidate.visible, html: candidate.visible ? candidate.html : "" }
  for (const listener of presentationListeners) listener(overviewPresentation)
})
ipcRenderer.on("desktop:chat-surface-request-close", () => {
  void (async () => {
    let issue: ProtocolError | null = null
    try { await beforeClose?.() }
    catch (cause) { issue = normalize_error(cause, { source: "desktop", operation: "chat_surface_release" }) }
    // The Host always destroys the view after ACK or its bounded timeout.
    // A failed release is forwarded with the original six-field error.
    await ipcRenderer.invoke("desktop:chat-surface-release-done", issue)
  })()
})

contextBridge.exposeInMainWorld("hhChatSurface", {
  onUI(listener: (values: ChatUISnapshot[]) => void): () => void {
    uiListeners.add(listener); listener(uiSnapshots)
    return () => { uiListeners.delete(listener) }
  },
  async uiAction(event: ChatUIEvent): Promise<void> {
    const result: Result<true> = await ipcRenderer.invoke("desktop:chat-surface-ui-action", event)
    if (result.error) throw result.error
  },
  async context(): Promise<ChatSurfaceDescriptor> {
    const result: Result<ChatSurfaceDescriptor> = await ipcRenderer.invoke("desktop:chat-surface-context")
    if (result.error) throw result.error
    if (!result.value) throw new Error("Chat Workspace native child has no surface context")
    return result.value
  },
  async ready(): Promise<void> {
    const result: Result<true> = await ipcRenderer.invoke("desktop:chat-surface-ready")
    if (result.error) throw result.error
  },
  async promote(conversationId: string): Promise<void> {
    const result: Result<true> = await ipcRenderer.invoke("desktop:chat-surface-promote", conversationId)
    if (result.error) throw result.error
  },
  onBeforeClose(listener: () => Promise<void> | void): () => void {
    if (typeof listener !== "function") throw new Error("Chat Surface release handler is required")
    beforeClose = listener
    return () => { if (beforeClose === listener) beforeClose = null }
  },
  onOverviewReserve(listener: (pixels: number) => void): () => void {
    if (typeof listener !== "function") throw new Error("Overview reserve listener is required")
    overviewListeners.add(listener)
    listener(overviewReserve)
    return () => { overviewListeners.delete(listener) }
  },
  onOverviewPresentation(listener: (value: OverviewPresentation) => void): () => void {
    if (typeof listener !== "function") throw new Error("Overview presentation listener is required")
    presentationListeners.add(listener)
    listener(overviewPresentation)
    return () => { presentationListeners.delete(listener) }
  },
  async overviewAction(action: string): Promise<void> {
    const result: Result<true> = await ipcRenderer.invoke("desktop:chat-surface-overview-action", action)
    if (result.error) throw result.error
  },
  async navigate(intent: ChatSurfaceNavigationIntent): Promise<void> {
    const result: Result<true> = await ipcRenderer.invoke("desktop:chat-surface-navigate", intent)
    if (result.error) throw result.error
  },
})

/** The child ChatContainer may use the same non-domain OS operations as the
 * original parent. Host controls the allowlist and authenticates each view. */
contextBridge.exposeInMainWorld("desktopNative", {
  // Spawned Workspace Frontend children have their own HTTP origin. Domain
  // requests never traverse the Desktop Host in that mode.
  ...(!new URLSearchParams(location.search).has("cap") ? {
    async requestChat(request: import("@hh/desktop-protocol/types").DesktopRequest): Promise<Result> {
      return ipcRenderer.invoke("desktop:chat-request", request)
    },
  } : {}),
  async copyText(value: string): Promise<Result<true>> {
    return value.length <= INLINE_CLIPBOARD_CHARS
      ? ipcRenderer.invoke("desktop:chat-surface-system", "copyText", value)
      : copyTextWithChunks(value, request =>
        ipcRenderer.invoke("desktop:chat-surface-system", "copyTextChunk", request))
  },
  async openRepository(path: string): Promise<Result<true>> {
    return ipcRenderer.invoke("desktop:chat-surface-system", "openRepository", path)
  },
  async chooseRepository(): Promise<string | null> {
    const result: Result<string | null> = await ipcRenderer.invoke("desktop:chat-surface-system", "chooseRepository")
    if (result.error) throw result.error
    return result.value
  },
})
}
