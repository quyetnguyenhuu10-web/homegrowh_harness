import { error, object, type DesktopBridge, type DesktopNavigationLocation,
  type DesktopPanelState, type HostEvent, type ImageAttachment, type Result } from "../protocol.public.js"
import { createUiModelCatalogCache } from "./model_catalog_cache.js"

// Shared across Chat Workspace mounts for the lifetime of this renderer.
const modelCatalogCache = createUiModelCatalogCache()

type NativeBridge = {
  shellReady(): Promise<void>
  setLayoutState(state: DesktopPanelState): void
  extensionConversation(conversationId: string): void
  activeRepository(value: { conversationId: string; repositoryPath: string }): void
  navigationVisit(location: DesktopNavigationLocation): void
  navigationForgetConversation(conversationId: string): void
  setNavigationHandler(handler: (location: DesktopNavigationLocation) => Promise<void>): () => void
  chooseRepository(): Promise<string | null>
  openRepository(path: string): Promise<Result<true>>
  copyText(text: string): Promise<Result<true>>
}
export type ImageUploadTransport = {
  uploadImage(conversationId: string, file: File, progress: (loaded: number, total: number) => void): Promise<{
    id: string; mime: string; size: number }>
  imageUrl(conversationId: string, id: string): string
}
declare global {
  interface Window {
    desktop: DesktopBridge
    desktopNative: NativeBridge
  }
}

const host = (): NativeBridge => {
  if (!window.desktopNative) throw error("desktop_native", "Chat Workspace native window bridge is unavailable")
  return window.desktopNative
}

/** Session events and paged history stay between the plugin renderer and its
 * private localhost HTTP server. Native windows and clipboard use Host IPC;
 * extensions have their own Host-owned contribution and lifecycle channel.
 */
export function createDesktopTransport(assetBase: string): DesktopBridge {
  const base = new URL(assetBase)
  return {
  imageUrl(conversationId, id) {
    return new URL(`image/${encodeURIComponent(conversationId)}/${encodeURIComponent(id)}`, base).href
  },
  uploadImage(conversationId, file, progress) {
    return new Promise<ImageAttachment>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open("POST", new URL(`image-upload/${encodeURIComponent(conversationId)}`, base).href)
      xhr.setRequestHeader("Content-Type", "application/octet-stream")
      xhr.upload.onprogress = event => progress(event.loaded, event.lengthComputable ? event.total : file.size)
      xhr.onerror = () => reject(Error("Không thể tải ảnh lên Host."))
      xhr.onabort = () => reject(Error("Tải ảnh đã bị hủy."))
      xhr.onload = () => {
        try {
          const packet: unknown = JSON.parse(xhr.responseText)
          if (!object(packet) || packet.error !== null || !object(packet.value))
            throw Error(object(packet) && object(packet.error) && typeof packet.error.message === "string"
              ? packet.error.message : "Host từ chối ảnh.")
          const value = packet.value
          if (typeof value.id !== "string" || typeof value.mime !== "string" || typeof value.size !== "number")
            throw Error("Host trả thông tin ảnh không hợp lệ.")
          resolve({ id: value.id, mime: value.mime, size: value.size })
        } catch (cause) { reject(cause) }
      }
      xhr.send(file)
    }).then(async attachment => {
      // Prepare the SAME URL used by transcript images, not just the local
      // draft blob. Upload is ready only when the complete image is decoded.
      const preview = new Image()
      preview.src = new URL(`image/${encodeURIComponent(conversationId)}/${encodeURIComponent(attachment.id)}`, base).href
      try { await preview.decode() }
      catch (cause) {
        throw error("image_preview", "Không thể tải đầy đủ ảnh để hiển thị. Hãy xóa ảnh và thử lại.",
          [{ url: preview.src, reason: String(cause) }])
      }
      return attachment
    })
  },
  async request(request) {
    try {
      const outgoing = request.method === "bootstrap" && modelCatalogCache.token()
        ? { ...request, knownModelCatalogToken: modelCatalogCache.token() } : request
      const response = await fetch(new URL("api", base), {
        method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: outgoing }),
        // A stalled catch-up must not block future focus/reconnect attempts.
        ...(request.method === "resync" ? { signal: AbortSignal.timeout(20000) } : {}),
      })
      if (!response.ok) throw error("chat_api", "Chat Workspace HTTP request failed",
        [{ status: response.status, method: request.method }])
      const payload: unknown = await response.json()
      if (!object(payload) || !("error" in payload) || !("value" in payload))
        throw error("chat_api", "Invalid Chat Workspace Result envelope")
      if (request.method === "bootstrap" && payload.error === null) {
        return { ...payload, value: modelCatalogCache.hydrate(payload.value) } as Result
      }
      return payload as Result
    } catch (cause) {
      return { value: null, error: object(cause) && typeof cause.source === "string" &&
        typeof cause.operation === "string" && typeof cause.type === "string" &&
        typeof cause.message === "string" && Array.isArray(cause.data) &&
        Array.isArray(cause.causes) ? cause as Result<never>["error"] : error("chat_api",
        "Chat Workspace request failed", [{ method: request.method, reason: String(cause) }]) }
    }
  },
  chooseRepository: () => host().chooseRepository(),
  openRepository: path => host().openRepository(path),
  copyText: text => host().copyText(text),
  subscribe(listener) {
    let stream: EventSource
    let stopped = false, opened = false, interrupted = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const message = (event: MessageEvent) => {
      try {
        const parsed: unknown = JSON.parse(event.data)
        if (!object(parsed) || typeof parsed.type !== "string") throw Error("Invalid agent event")
        const update = parsed as HostEvent
        if (update.type === "model_catalog") {
          const cached = modelCatalogCache.accept(update)
          if (cached) { listener({ ...update, models: cached }); return }
        }
        listener(update)
      } catch (cause) {
        listener({ type: "error", error: error("event_stream",
          "Chat Workspace event could not be decoded", [{ reason: String(cause) }]) })
      }
    }
    const connect = () => {
      if (stopped) return
      stream = new EventSource(new URL("events", base))
      stream.onmessage = message
      stream.onopen = () => {
        // EventSource handles transient disconnects itself. It never replays
        // events missed while suspended, so the next open requires catch-up.
        if (opened || interrupted) listener({ type: "resync_required" })
        opened = true; interrupted = false
      }
      stream.onerror = () => {
        interrupted = true
        if (stopped || stream.readyState !== EventSource.CLOSED) return
        listener({ type: "error", error: error("event_stream",
          "Chat Workspace event connection closed") })
        // Fatal EventSource errors do not use the browser's built-in retry.
        // Keep one bounded retry timer, including while the window is blurred.
        retry = setTimeout(connect, 2000)
      }
    }
    connect()
    return () => { stopped = true; if (retry) clearTimeout(retry); stream.close() }
  },
}
}
