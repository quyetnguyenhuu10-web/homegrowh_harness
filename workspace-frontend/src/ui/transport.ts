import type { ProtocolError as HHError, Bootstrap, BootstrapWire, Model,
  DesktopBridge, DesktopNavigationLocation, DesktopPanelState,
  HostEvent, ImageAttachment, Result } from "@hh/desktop-protocol/types"
import { createModelCatalogCache } from "@hh/chat-client/model-catalog"
import { readHistoryPageSse, createHostEventFragmentDecoder } from "@hh/desktop-protocol/renderer-stream"
import type { ReadonlyFolderEvent } from "../readonly_folder_event.js"
import type { FontUploadTransport as SdkFontUploadTransport } from "@hh/chat-ui-react/uploaded-fonts"
import type { FontMetadata } from "../fonts/font_metadata.contract.js"
import type { ReadonlyDirectoryEntry } from "./transport.contract.js"

type FontUploadTransport = SdkFontUploadTransport<FontMetadata>
type CustomFont = Awaited<ReturnType<FontUploadTransport["listFonts"]>>[number]

/** Browser-native capabilities belong to Host. The transport composes them
 * with the backend HTTP/SSE operations without exposing a second owner. */
type NativeBridge = {
  /** Trusted Electron preload routes Chat-owned commands to Chat directly.
   * Browser-only clients keep the Root HTTP fallback. */
  requestChat?(request: import("@hh/desktop-protocol/types").DesktopRequest): Promise<Result>
  chatSurfaces?: {
    open(input: { surfaceId: string; slotId: string; conversationId: string;
      kind: "primary" | "sidebar" | "vendor"; draftRepositoryPath?: string }): Promise<void>
    close(surfaceId: string): Promise<void>
    onPromoted?(listener: (value: { surfaceId: string; conversationId: string }) => void): () => void
  }
  vendorConversations?: {
    register?(port: import("@hh/desktop-protocol/types").VendorConversationWorkspacePort): () => void
    open(conversation: import("@hh/desktop-protocol/types").Conversation): Promise<void>
    createFrom(conversation: import("@hh/desktop-protocol/types").Conversation): Promise<void>
    subscribe?(listener: () => void): () => void
    refresh?(conversations: import("@hh/desktop-protocol/types").Conversation[]): void
    mountIcon?(extensionId: string, slotId: string): Promise<void>
  }
  pages?: import("@hh/desktop-protocol/types").HostPagePort
  shellReady(): Promise<void>
  setLanguage(locale: "vi" | "en"): void
  setLayoutState(state: DesktopPanelState): void
  setWorkspaceFrame?(state: { view: "home" | "mcp" | "personalization"; navigationOpen: boolean }): void
  mountOverviewAction?(slotId: string): () => void
  onOverviewPresentation?(listener: (value: { visible: boolean; html: string; title: string }) => void): () => void
  overviewAction?(action: string): Promise<void>
  setHeaderActions?(actions: { newChat(): void | Promise<void> }): () => void
  extensionConversation(conversationId: string): Promise<boolean>
  conversationCatalog?(conversations: import("@hh/desktop-protocol/types").Conversation[], repositoryPaths?: string[]): boolean
  rememberRepository?(repositoryPath: string): void
  selectDraftRepository?(repositoryPath: string): boolean
  clearRepositorySelection?(): void
  activeRepository(value: { conversationId: string | null; repositoryPath: string }): Promise<boolean>
  navigationVisit(location: DesktopNavigationLocation): void
  navigationForgetConversation(conversationId: string): void
  setNavigationHandler(handler: (location: DesktopNavigationLocation) => Promise<void>): () => void
  chooseRepository(): Promise<string | null>
  openRepository(path: string): Promise<Result<true>>
  copyText(text: string): Promise<Result<true>>
}

declare global {
  interface Window {
    desktop: DesktopBridge
    desktopNative: NativeBridge
  }
}

// Shared across Chat Workspace mounts for the lifetime of this renderer.
let modelCatalogCache: ReturnType<typeof createModelCatalogCache<Model, BootstrapWire, Bootstrap, HostEvent>> | undefined

export type TransportProtocol = {
  error(operation: string, message: string, data?: unknown[]): HHError
  object(value: unknown): value is Record<string, unknown>
  isError(value: unknown): value is HHError
  normalizeError(cause: unknown, context: { source: string; operation: string; data?: unknown[] }): HHError
}

export type { ImageUploadTransport } from "./transport.contract.js";
/** Decode the Result on both success and failure HTTP statuses. HTTP metadata
 * is context, never a replacement for an error already supplied by the backend. */
function decodeResult(body: string, status: number, operation: string, context: Record<string, unknown>,
  port: TransportProtocol): Result {
  const { error, object, isError: is_hh_error, normalizeError: normalize_error } = port
  const data = [{ ...context, status, body }]
  let payload: unknown
  try { payload = JSON.parse(body) }
  catch (cause) {
    throw { ...error(operation, "Chat Workspace response is not JSON", data),
      causes: [normalize_error(cause, { source: "desktop", operation: "JSON.parse" })] } satisfies HHError
  }
  if (object(payload) && is_hh_error(payload.error) && (!("value" in payload) || payload.value === null))
    return { value: null, error: payload.error }
  if (!object(payload) || !("value" in payload) || !("error" in payload)
    || payload.error !== null && (payload.value !== null || !is_hh_error(payload.error))) {
    throw { ...error(operation, "Invalid Chat Workspace Result envelope", [{ ...context, status, payload }]),
      causes: object(payload) && is_hh_error(payload.error) ? [payload.error] : [] } satisfies HHError
  }
  if (status < 200 || status >= 300) throw error(operation, "Chat Workspace HTTP request failed", data)
  return { value: payload.value, error: null }
}

/** Session events and paged history stay between the plugin renderer and its
 * private localhost HTTP server. Native windows and clipboard use Host IPC;
 * extensions have their own Host-owned contribution and lifecycle channel.
 */
export type ChatWorkspaceTransport = DesktopBridge & FontUploadTransport & {
  listExplorerDirectory(conversationId: string, path: string): Promise<ReadonlyDirectoryEntry[]>
  subscribeReadonlyFolderEvents(listener: (event: ReadonlyFolderEvent) => void): () => void
}

export function createDesktopTransport(assetBase: string, port: TransportProtocol): ChatWorkspaceTransport {
  const { error, object, isError: is_hh_error, normalizeError: normalize_error } = port
  const nativeHost = (): NativeBridge => {
    if (!window.desktopNative) throw error("desktop_native", "Chat Workspace native window bridge is unavailable")
    return window.desktopNative
  }
  const cache = modelCatalogCache ??= createModelCatalogCache<Model, BootstrapWire, Bootstrap, HostEvent>({ object, error })
  const base = new URL(assetBase)
  const chatOwned = new Set([
    "panel_context", "terminal_finish_early",
    "create", "send", "get_access", "set_access", "set_permission",
    "get_filesystem_mode", "set_filesystem_mode", "get_host_loopback",
    "set_host_loopback", "get_read_only_folders", "set_read_only_folders",
    "mcp_list", "mcp_create", "mcp_connect", "set_collapsed_repositories", "undo_files",
  ])
  const readonlyFolderListeners = new Set<(event: ReadonlyFolderEvent) => void>()
  const observers = new Set<(event: HostEvent) => void>()
  let disconnectEvents: (() => void) | undefined
  const startEvents = (listener: (event: HostEvent) => void) => {
    let stream: EventSource
    let stopped = false, opened = false, interrupted = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const fragments = createHostEventFragmentDecoder()
    const message = (event: MessageEvent) => {
      if (stopped) return
      let update: HostEvent
      try {
        const parsed: unknown = fragments.push(JSON.parse(event.data))
        if (parsed === null) return
        if (!object(parsed) || typeof parsed.type !== "string") throw error("event_stream", "Invalid agent event", [{ payload: parsed }])
        if (parsed.type === "readonly_folder_changed" || parsed.type === "readonly_folder_selection") {
          if (typeof parsed.conversationId !== "string"
            || parsed.type === "readonly_folder_changed"
              && (!Array.isArray(parsed.directories) || !parsed.directories.every(path =>
                path === null || typeof path === "string"))
            || parsed.type === "readonly_folder_selection" && (!Array.isArray(parsed.paths)
              || !parsed.paths.every(path => typeof path === "string")))
            throw error("event_stream", "Invalid read-only folder event")
          for (const observer of readonlyFolderListeners) observer(parsed as ReadonlyFolderEvent)
          return
        }
        update = parsed as HostEvent
        if (update.type === "model_catalog") {
          const cached = cache.accept(update)
          if (cached) update = { ...update, models: cached }
        }
      } catch (cause) {
        fragments.reset()
        listener({ type: "error", error: { ...error("event_stream",
          "Chat Workspace event could not be decoded", [{ payload: event.data }]),
          causes: [normalize_error(cause, { source: "desktop", operation: "decode_event" })] } })
        // An incomplete group must never be treated as a successfully loaded
        // page. Reconcile the original viewport via the existing resync path.
        listener({ type: "resync_required" })
        return
      }
      // Observer failures belong to the observer, not the SSE/JSON decoder.
      try { listener(update) }
      catch (cause) { listener({ type: "error", error: normalize_error(cause, {
        source: "desktop", operation: "event_listener",
      }) }) }
    }
    const connect = () => {
      if (stopped) return
      stream = new EventSource(new URL("events", base))
      stream.onmessage = message
      stream.onopen = () => {
        // EventSource handles transient disconnects itself. It never replays
        // events missed while suspended, so the next open requires catch-up.
        if (opened || interrupted) {
          fragments.reset()
          listener({ type: "resync_required" })
        }
        opened = true; interrupted = false
      }
      stream.onerror = () => {
        const firstInterruption = !interrupted
        interrupted = true
        // Reconnected subscriptions start at a new logical event boundary.
        // Never join an incomplete fragment from the old connection to it.
        fragments.reset()
        if (stopped) return
        if (firstInterruption) listener({ type: "error", error: error("event_stream",
          "Chat Workspace event connection interrupted") })
        if (stream.readyState !== EventSource.CLOSED) return
        // Fatal EventSource errors do not use the browser's built-in retry.
        // Keep one bounded retry timer, including while the window is blurred.
        retry = setTimeout(connect, 2000)
      }
    }
    connect()
    return () => { stopped = true; fragments.reset(); if (retry) clearTimeout(retry); stream.close() }
  }
  const isFont = (value: unknown): value is CustomFont => object(value)
    && typeof value.id === "string" && /^[a-f0-9]{64}$/.test(value.id)
    && value.family === `HHFont_${value.id}` && typeof value.name === "string" && value.name.length > 0
    && typeof value.format === "string" && ["ttf", "otf", "woff", "woff2"].includes(value.format)
    && Number.isSafeInteger(value.size) && Number(value.size) > 0 && Number(value.size) <= 8 * 1024 * 1024
  const fontRequest = async (endpoint: string, init?: RequestInit): Promise<unknown> => {
    let response: Response
    try { response = await fetch(new URL(endpoint, base), { cache: "no-store", ...init }) }
    catch (cause) { throw normalize_error(cause, { source: "desktop", operation: "font_request",
      data: [{ endpoint, method: init?.method ?? "GET" }] }) }
    const result = decodeResult(await response.text(), response.status, "font_request", { endpoint }, port)
    if (result.error) throw result.error
    return result.value
  }
  const fontList = (value: unknown): CustomFont[] => {
    if (!Array.isArray(value) || !value.every(isFont)) throw error("font_list", "Invalid font library metadata")
    return value
  }
  const fontPath = (id: string) => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw error("font_request", "Invalid font ID")
    return `font/${id}`
  }
  const ensureEvents = () => {
    if (!disconnectEvents) disconnectEvents = startEvents(event => {
      for (const receive of observers) {
        try { receive(event) }
        catch (cause) { receive({ type: "error", error: normalize_error(cause, {
          source: "desktop", operation: "event_listener",
        }) }) }
      }
    })
  }
  const releaseEvents = () => {
    if (!observers.size) { disconnectEvents?.(); disconnectEvents = undefined }
  }
  return {
  async listFonts() { return fontList(await fontRequest("fonts")) },
  async uploadFont(file) {
    const value = await fontRequest(`font-upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
    })
    if (!isFont(value)) throw error("font_import", "Invalid imported font metadata")
    return value
  },
  async fontBytes(id) {
    const endpoint = fontPath(id)
    let response: Response
    try { response = await fetch(new URL(endpoint, base), { cache: "no-store" }) }
    catch (cause) { throw normalize_error(cause, { source: "desktop", operation: "font_read", data: [{ id }] }) }
    if (!response.ok) {
      const result = decodeResult(await response.text(), response.status, "font_read", { id }, port)
      if (result.error) throw result.error
      throw error("font_read", "Font data could not be read", [{ id, status: response.status }])
    }
    return response.arrayBuffer()
  },
  async removeFont(id) { return fontList(await fontRequest(fontPath(id), { method: "DELETE" })) },
  async listExplorerDirectory(conversationId, path) {
    let result: Result
    if (window.desktopNative?.requestChat || (window.desktopNative && base.searchParams.get("hh_workspace_frontend") !== "1"
      && !(base.searchParams.has("hh_chat_surface") && base.searchParams.has("cap")))) {
      // Desktop's authenticated preload sends this operation straight to the
      // Chat-owned filesystem service, which validates the repository boundary.
      // The capability token never enters the renderer or a URL query string.
      if (!window.desktopNative.requestChat)
        throw error("list_directory", "Chat-native File Explorer route is unavailable")
      result = await window.desktopNative.requestChat({ method: "list_directory", conversationId, path })
      if (!object(result) || !("value" in result) || !("error" in result)
        || result.error !== null && !is_hh_error(result.error))
        throw error("list_directory", "Chat Workspace returned an invalid File Explorer Result")
    } else {
      // Browser-only clients still use their normal HTTP transport. The
      // Desktop route above never sends File Explorer requests into Root.
      const url = new URL("directory", base)
      url.searchParams.set("conversationId", conversationId)
      url.searchParams.set("path", path)
      const response = await fetch(url, { cache: "no-store" })
      result = decodeResult(await response.text(), response.status, "list_directory", { conversationId, path }, port)
    }
    if (result.error !== null) throw result.error
    if (!Array.isArray(result.value) || !result.value.every(entry => object(entry)
      && typeof entry.name === "string" && typeof entry.path === "string"
      && (entry.type === "directory" || entry.type === "file"
        || entry.type === "symlink" || entry.type === "other")))
      throw error("list_directory", "Chat Workspace returned invalid directory entries")
    return result.value as ReadonlyDirectoryEntry[]
  },
  subscribeReadonlyFolderEvents(listener) {
    readonlyFolderListeners.add(listener)
    return () => { readonlyFolderListeners.delete(listener) }
  },
  imageUrl(conversationId, id) {
    return new URL(`image/${encodeURIComponent(conversationId)}/${encodeURIComponent(id)}`, base).href
  },
  uploadImage(conversationId, file, progress) {
    return new Promise<ImageAttachment>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open("POST", new URL(`image-upload/${encodeURIComponent(conversationId)}`, base).href)
      xhr.setRequestHeader("Content-Type", "application/octet-stream")
      xhr.upload.onprogress = event => progress(event.loaded, event.lengthComputable ? event.total : file.size)
      xhr.onerror = () => reject({ ...error("image_upload", "Không thể tải ảnh lên Host.", [{ status: xhr.status }]), type: "dependency_error" })
      xhr.onabort = () => reject({ ...error("image_upload", "Tải ảnh đã bị hủy."), type: "cancelled" })
      xhr.onload = () => {
        try {
          const packet = decodeResult(xhr.responseText, xhr.status, "image_upload", { conversationId }, port)
          if (packet.error !== null) throw packet.error
          const value = packet.value
          if (!object(value) || typeof value.id !== "string" || typeof value.mime !== "string" || typeof value.size !== "number")
            throw error("image_upload", "Host trả thông tin ảnh không hợp lệ.", [{ payload: value }])
          resolve({ id: value.id, mime: value.mime, size: value.size })
        } catch (cause) { reject(normalize_error(cause, { source: "desktop", operation: "image_upload" })) }
      }
      xhr.send(file)
    }).then(async attachment => {
      // Prepare the SAME URL used by transcript images, not just the local
      // draft blob. Upload is ready only when the complete image is decoded.
      const preview = new Image()
      preview.src = new URL(`image/${encodeURIComponent(conversationId)}/${encodeURIComponent(attachment.id)}`, base).href
      try { await preview.decode() }
      catch (cause) {
        throw { ...error("image_preview", "Không thể tải đầy đủ ảnh để hiển thị. Hãy xóa ảnh và thử lại.",
          [{ url: preview.src }]), causes: [normalize_error(cause, { source: "desktop", operation: "image_decode" })] } satisfies HHError
      }
      return attachment
    })
  },
  async request(request) {
    try {
      const outgoing = request.method === "bootstrap" && cache.token()
        ? { ...request, knownModelCatalogToken: cache.token() } : request
      if (chatOwned.has(request.method) && window.desktopNative?.requestChat) {
        const result = await window.desktopNative.requestChat(outgoing)
        if (!object(result) || !("value" in result) || !("error" in result))
          throw error("chat_api", "Chat owner returned an invalid Result")
        return result
      }
      let response: Response
      try {
        response = await fetch(new URL("api", base), {
          method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json",
            ...(request.method === "page" ? { Accept: "text/event-stream, application/json" } : {}) },
          body: JSON.stringify({ request: outgoing }),
          // A stalled catch-up must not block future focus/reconnect attempts.
          ...(request.method === "resync" || request.method === "activity_snapshot" ? { signal: AbortSignal.timeout(20000) } : {}),
        })
      } catch (cause) {
        // fetch rejects before an HTTP status exists (backend exited, socket
        // closed, network blocked, or an aborted request). This is NOT a
        // protocol decoding error and must retain its original diagnostic.
        const timedOut = object(cause) && cause.name === "TimeoutError"
        return { value: null, error: {
          source: "desktop", operation: "chat_api", type: "dependency_error",
          message: timedOut ? "Chat Workspace backend không phản hồi kịp thời"
            : "Mất kết nối với Chat Workspace backend",
          data: [{ method: request.method, endpoint: base.origin, reason: String(cause) }],
          causes: [normalize_error(cause, { source: "desktop", operation: "fetch" })],
        } }
      }
      const contentType = response.headers.get("content-type") ?? ""
      const body = request.method === "page" && contentType.includes("text/event-stream")
        ? await readHistoryPageSse(response) : await response.text()
      const payload = decodeResult(body, response.status, "chat_api", { method: request.method }, port)
      if (request.method === "bootstrap" && payload.error === null) {
        return { ...payload, value: cache.hydrate(payload.value) } as Result
      }
      return payload
    } catch (cause) {
      return { value: null, error: is_hh_error(cause) ? cause : normalize_error(cause,
        { source: "desktop", operation: "chat_api", data: [{ method: request.method }] }) }
    }
  },
  chooseRepository: () => nativeHost().chooseRepository(),
  openRepository: (path: string) => nativeHost().openRepository(path),
  copyText: async (text: string) => {
    if (window.desktopNative) return window.desktopNative.copyText(text)
    try {
      await navigator.clipboard.writeText(text)
      return { value: true, error: null }
    } catch (cause) {
      return { value: null, error: normalize_error(cause, { source: "workspace_frontend", operation: "copyText" }) }
    }
  },
  subscribe(listener) {
    observers.add(listener)
    ensureEvents()
    return () => {
      observers.delete(listener)
      releaseEvents()
    }

  },
}
}
