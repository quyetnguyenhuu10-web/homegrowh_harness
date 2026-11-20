import type { DesktopRequest, DesktopResync, HostEvent, ProtocolError, ImageAttachment } from "@hh/desktop-protocol/types"

/** The LAN gateway serves the mobile SPA at /<bearer>/mobile/ and the
 * existing Chat Workspace RPC/SSE API at /<bearer>/. The gateway owns access;
 * this browser capability only communicates using that already-authorized URL. */
export function remoteApiBase(page: URL, configured?: string): URL {
  const mobilePath = /\/(?:mobile|web)\/(?:index\.html)?$/.test(page.pathname)
  const base = configured ? new URL(configured, page) : mobilePath
    ? new URL("../", page.pathname.endsWith("/index.html") ? new URL("./", page) : page)
    : new URL("./", page)
  if (base.origin !== page.origin || !base.pathname.endsWith("/"))
    throw Error("Remote Harness API phải ở cùng địa chỉ bảo vệ với trang mobile")
  return base
}

declare global {
  interface Window { __HH_REMOTE_API_BASE__?: string }
}

function protocolError(operation: string, message: string, cause?: unknown): ProtocolError {
  return { source: "remote_mobile", operation, type: "dependency_error", message,
    data: cause === undefined ? [] : [{ reason: String(cause) }], causes: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unwrap(body: unknown, operation: string): unknown {
  if (!isRecord(body) || !("value" in body) || !("error" in body))
    throw protocolError(operation, "Host trả dữ liệu không đúng giao thức")
  if (body.error !== null) {
    if (!isRecord(body.error) || typeof body.error.message !== "string")
      throw protocolError(operation, "Host trả lỗi không đúng giao thức")
    throw body.error as ProtocolError
  }
  return body.value
}

export type RemoteTransport = ReturnType<typeof createRemoteTransport>

export function createRemoteTransport(base: URL) {
  const address = (path: string) => new URL(path, base)
  async function wire<T = unknown>(input: DesktopRequest | {
    method: "web_vendor_create" | "web_vendor_action" | "web_vendor_open" | "web_vendor_conversation";
    extensionId: "codex-gateway" | "antigravity";
    repositoryPath?: string;
    action?: "status" | "start" | "login" | "create" | "list" | "query" | "repositories" | "authorize" | "title";
    conversationId?: string
  }): Promise<T> {
    let response: Response
    try {
      response = await fetch(address("api"), {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: input }),
      })
    } catch (cause) {
      throw protocolError(input.method, "Không thể kết nối đến Harness trên PC", cause)
    }
    let payload: unknown
    try { payload = await response.json() }
    catch (cause) { throw protocolError(input.method, "Host không trả JSON hợp lệ", cause) }
    // The backend owns the canonical Result envelope, including HHError.
    const value = unwrap(payload, input.method)
    if (!response.ok) throw protocolError(input.method, `Host trả HTTP ${response.status}`)
    return value as T
  }
  const request = <T = unknown>(input: DesktopRequest) => wire<T>(input)
  return {
    base,
    request,
    async openVendorPanel(extensionId: "codex-gateway" | "antigravity") {
      await wire<{ ready: boolean }>({ method: "web_vendor_open", extensionId })
      return new URL(`vendor/${extensionId}/`, base)
    },
    vendorConversation<T = unknown>(extensionId: "codex-gateway" | "antigravity",
      action: "create" | "list" | "query" | "repositories" | "authorize" | "title",
      input: { repositoryPath?: string; conversationId?: string } = {}) {
      return wire<T>({ method: "web_vendor_conversation", extensionId, action, ...input })
    },
    vendorTabsAsset(name: "vendor-tabs.js" | "vendor-tabs.css") {
      return address(`vendor-tabs/${name}`)
    },
    createVendorConversation(repositoryPath: string, extensionId: "codex-gateway" | "antigravity") {
      return wire<{ id: string; title: string; repositoryPath: string; chat_vendor: { extension_id: string } }>({
        method: "web_vendor_create", repositoryPath, extensionId,
      })
    },
    vendorAction(extensionId: "codex-gateway" | "antigravity", action: "status" | "start" | "login") {
      return wire<{ authorize_url?: string; running?: boolean; connected?: boolean }>({
        method: "web_vendor_action", extensionId, action,
      })
    },
    async resync(conversationId: string, viewId: string) {
      return request<DesktopResync | null>({ method: "resync", conversationId, viewId })
    },
    subscribe(listener: (event: HostEvent) => void): () => void {
      const stream = new EventSource(address("events"))
      let opened = false
      stream.onopen = () => {
        if (opened) listener({ type: "resync_required" })
        opened = true
      }
      stream.onmessage = event => {
        try {
          const parsed: unknown = JSON.parse(event.data)
          if (!isRecord(parsed) || typeof parsed.type !== "string")
            throw Error("Invalid event shape")
          listener(parsed as HostEvent)
        } catch (cause) { listener({ type: "error", error: protocolError("event_stream", "SSE lỗi dữ liệu", cause) }) }
      }
      stream.onerror = () => {
        // EventSource retries; catch up even if no new event was emitted.
        if (opened) listener({ type: "resync_required" })
      }
      return () => stream.close()
    },
    imageUrl(conversationId: string, id: string) {
      return address(`image/${encodeURIComponent(conversationId)}/${encodeURIComponent(id)}`).href
    },
    async uploadImage(conversationId: string, file: File,
      progress: (loaded: number, total: number) => void): Promise<ImageAttachment> {
      return new Promise<ImageAttachment>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open("POST", address(`image-upload/${encodeURIComponent(conversationId)}`).href)
        xhr.setRequestHeader("Content-Type", "application/octet-stream")
        xhr.upload.onprogress = event => progress(event.loaded, event.lengthComputable ? event.total : file.size)
        xhr.onerror = () => reject(protocolError("image_upload", "Không thể tải ảnh lên PC"))
        xhr.onabort = () => reject(protocolError("image_upload", "Tải ảnh đã bị hủy"))
        xhr.onload = () => {
          try {
            const attachment = unwrap(JSON.parse(xhr.responseText) as unknown, "image_upload")
            if (!isRecord(attachment) || typeof attachment.id !== "string"
              || typeof attachment.mime !== "string" || typeof attachment.size !== "number")
              throw protocolError("image_upload", "Host trả ảnh không hợp lệ")
            resolve(attachment as ImageAttachment)
          } catch (cause) { reject(cause) }
        }
        xhr.send(file)
      })
    },
    async listDirectory(conversationId: string, path: string) {
      const url = address("directory")
      url.searchParams.set("conversationId", conversationId)
      url.searchParams.set("path", path)
      const response = await fetch(url, { cache: "no-store" })
      return unwrap(await response.json(), "list_directory") as Array<{ name: string; path: string; type: "file" | "directory" | "symlink" | "other" }>
    },
  }
}
