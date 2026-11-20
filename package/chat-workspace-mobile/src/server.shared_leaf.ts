/** @shared-leaf-reason: Chat Workspace's Public backend/runtime and separately
 * source-pinned HTTP API must share exactly one loopback HTTP, SSE, bearer-path,
 * Origin, font-upload and connection-teardown owner. Both inject canonical
 * Desktop request parsing and error normalization, never duplicate policy.
 * @shared-leaf-alternatives: Public-to-Public runtime import couples
 * independent application lifetimes; copying HTTP guards would diverge. */
import type { IncomingMessage, Server, ServerResponse, createServer } from "node:http"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve, extname, sep } from "node:path"
import { networkInterfaces } from "node:os"
import type { DesktopRequest, HostEvent, ImageAttachment, Result, ProtocolError } from "@hh/desktop-protocol/types"
import type { ChatWorkspaceServer } from "./server.contract.js"
import type { ReadonlyFolderEvent } from "./readonly_folder_event.js"
import type { CustomFontsPort } from "./backend/custom_fonts.contract.js"

export type WorkspaceServerPorts = {
  createServer: typeof createServer
  normalize_error(cause: unknown, context: { source: string; operation: string }): ProtocolError
  isRequest(value: unknown): value is DesktopRequest
  /** Injectable only for tests that do not possess a physical LAN interface. */
  networkInterfaces?: typeof networkInterfaces
}

export function createWorkspaceServerOwner(ports: WorkspaceServerPorts) {
  const { createServer, normalize_error, isRequest } = ports
  const isWebVendorId = (value: unknown): value is "codex-gateway" | "antigravity" =>
    value === "codex-gateway" || value === "antigravity"
  const interfaces = ports.networkInterfaces ?? networkInterfaces
  const ipv4 = (address: string): number | undefined => {
    const parts = address.split(".")
    if (parts.length !== 4 || parts.some(part => !/^(0|[1-9][0-9]{0,2})$/.test(part)
      || Number(part) > 255)) return undefined
    return parts.reduce((n, part) => (n * 256 + Number(part)) >>> 0, 0)
  }
  const privateIpv4 = (address: number) => (address >>> 24) === 10
    || (address >>> 20) === 0xac1
    || (address >>> 16) === 0xc0a8
  // Remote access grants the same user-facing chat controls as the Desktop UI.
  // Host-only model registration and MCP administration remain private.
  const remoteMethods = new Set<DesktopRequest["method"]>([
    "bootstrap", "activity_snapshot", "create", "open", "resync", "page",
    "release_view", "composer_snapshot", "send", "cancel", "pause", "resume",
    "draft_queue_list", "queue_draft", "remove_draft", "edit_draft",
    "confirm_draft", "get_access", "set_access", "get_filesystem_mode",
    "set_filesystem_mode", "get_host_loopback", "set_host_loopback",
    "get_read_only_folders", "set_read_only_folders",
    "copy_session_raw", "rate_session", "rename_conversation",
    "get_conversation_database_path", "delete_conversation", "undo_files",
    "terminal_finish_early",
    "mcp_list", "set_collapsed_repositories", "set_ui_preferences",
    "workspace_access_pending", "workspace_access_decision",
    "extension_deploy_pending", "extension_deploy_decision",
    "terminal_unsandboxed_pending", "terminal_unsandboxed_decision",
  ])
  function responseError(cause: unknown, operation: string): Result {
    return { value: null, error: normalize_error(cause, {
      source: "chat_workspace", operation,
    }) }
  }
  /** One HTTP/SSE owner. Local-only by default; explicit LAN access receives
   * a distinct bearer URL and strictly scoped remote view identities. */
async function openChatWorkspaceServer(
  assets: string, request: (input: DesktopRequest) => Promise<unknown>,
  images?: {
    upload(conversationId: string, source: IncomingMessage): Promise<ImageAttachment>
    read(conversationId: string, id: string): Promise<{ bytes: Buffer; mime: string }>
  },
  explorer?: { list(conversationId: string, path: string): Promise<unknown> },
  fonts?: CustomFontsPort,
  remote?: { lanIp: string; mobileAssets: string; port?: string;
    assetRoute?: "web" | "mobile" },
  web?: {
    createVendor(repositoryPath: string, extensionId: "codex-gateway" | "antigravity"): Promise<unknown>
    vendorAction(extensionId: "codex-gateway" | "antigravity",
      action: "status" | "start" | "login"): Promise<unknown>
    openVendorPanel(extensionId: "codex-gateway" | "antigravity", rendererOrigin: string): Promise<{ready: boolean}>
    proxyVendorPanel(extensionId: "codex-gateway" | "antigravity", resource: string,
      method: string, query: string, contentType: string | undefined, body: Buffer):
      Promise<{status: number; mime: string; bytes: Buffer}>
    vendorConversation(extensionId: "codex-gateway" | "antigravity",
      action: "create" | "list" | "query" | "repositories" | "authorize" | "title",
      repositoryPath?: string, conversationId?: string): Promise<unknown>
    vendorTabsAssetRoot: string
  },
): Promise<ChatWorkspaceServer<HostEvent | ReadonlyFolderEvent>> {
  const token = randomBytes(24).toString("hex")
  const base = `/${token}/`
  const root = resolve(assets)
  const remoteViews = new Set<string>()
  let lan: { ip: string; subnet: number; mask: number; root: string; base: string } | undefined
  const remotePort = remote?.port === undefined ? 0 : Number(remote.port)
  const remoteAssetRoute = remote?.assetRoute === "mobile" ? "mobile" : "web"
  const localPortText = process.env.HH_WEB_PORT ?? "0"
  if (!/^(?:0|[1-9][0-9]{0,4})$/.test(localPortText) || Number(localPortText) > 65535)
    throw new Error("Web Host port must be 0..65535")
  const localPort = Number(localPortText)
  if (remote) {
    if (remote.port !== undefined && (!/^[0-9]{4,5}$/.test(remote.port)
      || !Number.isSafeInteger(remotePort) || remotePort < 1024 || remotePort > 65535))
      throw new Error("Remote LAN port must be an integer from 1024 to 65535")
    const ip = ipv4(remote.lanIp)
    if (ip === undefined || !privateIpv4(ip)) throw new Error("Remote LAN IP must be a private IPv4 address")
    const address = Object.values(interfaces()).flatMap(entries => entries ?? []).find(entry =>
      entry.family === "IPv4" && !entry.internal && entry.address === remote.lanIp)
    if (!address) throw new Error("Remote LAN IP is not assigned to a non-loopback network interface")
    const mask = ipv4(address.netmask)
    if (mask === undefined || mask === 0 || ((~mask >>> 0) & ((~mask >>> 0) + 1)) !== 0)
      throw new Error("Remote LAN interface has an invalid IPv4 netmask")
    const mobileRoot = resolve(remote.mobileAssets)
    // An opt-in remote link must never lead to a broken SPA or a development
    // server. Require a production bundle before changing the listener bind.
    await readFile(resolve(mobileRoot, "index.html"))
    lan = { ip: remote.lanIp, subnet: ip & mask, mask, root: mobileRoot,
      base: `/${randomBytes(24).toString("hex")}/` }
  }
  const sockets = new Set<ServerResponse>()
  const mime = (path: string): string => ({
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
    ".png": "image/png", ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2", ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json", ".webp": "image/webp",
  } as Record<string, string>)[extname(path)] ?? "application/octet-stream"

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const port = server.address()
      if (!port || typeof port !== "object") { res.writeHead(503).end(); return }
      const host = req.headers.host
      const localHost = `127.0.0.1:${port.port}`
      const remoteHost = lan && `${lan.ip}:${port.port}`
      const local = host === localHost && url.pathname.startsWith(base)
        && (!lan || req.socket?.localAddress === "127.0.0.1")
      const peerIp = lan && ipv4((req.socket?.remoteAddress ?? "").replace(/^::ffff:/, ""))
      const remoteClient = !!lan && host === remoteHost && url.pathname.startsWith(lan.base)
        && req.socket?.localAddress === lan.ip && peerIp !== undefined
        && privateIpv4(peerIp) && (peerIp & lan.mask) === lan.subnet
      if (!local && !remoteClient) { res.writeHead(404).end(); return }
      const remoteOrigin = remoteClient ? `http://${remoteHost}` : undefined
      const origin = req.headers.origin
      if (origin && origin !== `http://${host}`
        || remoteClient && (req.headers["sec-fetch-site"] === "cross-site"
          || req.method !== "GET" && origin !== remoteOrigin)) {
        res.writeHead(403).end(); return
      }
      if (remoteClient) {
        res.setHeader?.("Referrer-Policy", "no-referrer")
        res.setHeader?.("X-Frame-Options", "DENY")
        res.setHeader?.("Cross-Origin-Resource-Policy", "same-origin")
      }
      const endpoint = url.pathname.slice((remoteClient ? lan!.base : base).length)
      const vendorAsset = /^vendor\/([a-z-]+)\/([a-z_]+(?:\.[a-z]+)?)$/.exec(endpoint)
      if (vendorAsset && web && isWebVendorId(vendorAsset[1])) {
        const method = req.method ?? ""
        if (!["GET", "POST"].includes(method)) { res.writeHead(405).end(); return }
        const chunks: Buffer[] = []
        let total = 0
        if (method === "POST") {
          for await (const chunk of req) {
            const piece = Buffer.from(chunk)
            total += piece.byteLength
            if (total > 4096) throw Error("Vendor request exceeds 4 KiB")
            chunks.push(piece)
          }
        }
        const result = await web.proxyVendorPanel(vendorAsset[1], vendorAsset[2]!,
          method, url.search, req.headers["content-type"], Buffer.concat(chunks))
        res.writeHead(result.status, { "Content-Type": result.mime,
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
        res.end(result.bytes); return
      }
      if (endpoint === "vendor-tabs/vendor-tabs.js" || endpoint === "vendor-tabs/vendor-tabs.css") {
        if (req.method !== "GET" || !web) { res.writeHead(404).end(); return }
        const filename = resolve(web.vendorTabsAssetRoot,
          endpoint.endsWith(".js") ? "vendor-tabs.js" : "vendor-tabs.css")
        const bytes = await readFile(filename)
        res.writeHead(200, { "Content-Type": mime(filename), "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff" })
        res.end(bytes); return
      }
      // A phone receives only the authored mobile bundle and an explicit
      // subset of Desktop operations. Desktop's local routes are unchanged.
      if (remoteClient && endpoint.startsWith(remoteAssetRoute + "/") && req.method === "GET") {
        const filename = resolve(lan!.root, endpoint.slice(remoteAssetRoute.length + 1))
        if (!filename.startsWith(lan!.root + sep)) { res.writeHead(404).end(); return }
        const content = await readFile(filename)
        res.setHeader?.("Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'")
        res.writeHead(200, { "Content-Type": mime(filename), "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff" })
        res.end(content)
        return
      }
      if (remoteClient && !["events", "api", "directory"].includes(endpoint)
        && !/^image\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,159})\/([0-9a-f]{64})$/.test(endpoint)
        && !/^image-upload\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,159})$/.test(endpoint)) {
        res.writeHead(404).end(); return
      }
      if (endpoint === "directory" && req.method === "GET" && explorer) {
        const conversationId = url.searchParams.get("conversationId") ?? ""
        const path = url.searchParams.get("path") ?? ""
        let result: Result
        try { result = { value: await explorer.list(conversationId, path), error: null } }
        catch (cause) { result = responseError(cause, "list_directory") }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff" })
        res.end(JSON.stringify(result))
        return
      }
      const fontAsset = /^font\/([0-9a-f]{64})$/.exec(endpoint)
      if (fonts && (endpoint === "fonts" && req.method === "GET"
        || endpoint === "font-upload" && req.method === "POST"
        || fontAsset && (req.method === "GET" || req.method === "DELETE"))) {
        try {
          if (fontAsset && req.method === "GET") {
            const result = await fonts.read(fontAsset[1]!)
            res.writeHead(200, { "Content-Type": result.mime, "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff" })
            res.end(result.bytes)
          } else {
            const result = endpoint === "fonts" ? await fonts.list()
              : endpoint === "font-upload" ? await fonts.upload(url.searchParams.get("name") ?? "", req.iterator({ destroyOnReturn: false }))
                : await fonts.remove(fontAsset![1]!)
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff" })
            res.end(JSON.stringify({ value: result, error: null }))
          }
        } catch (cause) {
          res.writeHead(422, { "Content-Type": "application/json", "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff" })
          // Bounded upload rejection must preserve the socket for the Result
          // envelope. Drain unread request bytes without retaining them.
          req.resume()
          res.end(JSON.stringify(responseError(cause, "font_" + req.method?.toLowerCase())))
        }
        return
      }
      // Font paths are a closed namespace, never fall through to static assets.
      if (endpoint === "fonts" || endpoint === "font-upload" || endpoint.startsWith("font/")) {
        res.writeHead(404).end(); return
      }
      const upload = /^image-upload\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,159})$/.exec(endpoint)
      if (upload && req.method === "POST" && images) {
        try {
          const result = await images.upload(upload[1]!, req)
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          res.end(JSON.stringify({ value: result, error: null }))
        } catch (cause) {
          res.writeHead(422, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          res.end(JSON.stringify(responseError(cause, "image_upload")))
        }
        return
      }
      const preview = /^image\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,159})\/([0-9a-f]{64})$/.exec(endpoint)
      if (preview && req.method === "GET" && images) {
        const result = await images.read(preview[1]!, preview[2]!)
        res.writeHead(200, { "Content-Type": result.mime, "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff" })
        res.end(result.bytes)
        return
      }
      if (endpoint === "events" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store", "Connection": "keep-alive",
          "X-Content-Type-Options": "nosniff" })
        res.write(": chat workspace event stream\n\n")
        sockets.add(res)
        req.once("close", () => sockets.delete(res))
        return
      }
      if (endpoint === "api" && req.method === "POST") {
        let bytes = 0
        const chunks: Buffer[] = []
        for await (const chunk of req) {
          const piece = Buffer.from(chunk)
          bytes += piece.length
          if (bytes > 16 * 1024 * 1024) throw new Error("Chat request exceeds 16 MiB")
          chunks.push(piece)
        }
        const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        if (!payload || typeof payload !== "object" || !("request" in payload)) {
          throw new Error("Unsupported Chat Workspace API request")
        }
        // Web Host's two built-in vendors are not a general extension loader.
        // Browser never receives a model-registration grant: these operations
        // are validated and performed by the server-owned vendor capability.
        const proposed: unknown = payload.request
        if (proposed && typeof proposed === "object" && "method" in proposed && web
          && ["web_vendor_create", "web_vendor_action", "web_vendor_open",
            "web_vendor_conversation"].includes(String(proposed.method))) {
          const input = proposed as Record<string, unknown>
          if (!isWebVendorId(input.extensionId)
            || proposed.method === "web_vendor_create"
              && (typeof input.repositoryPath !== "string" || !input.repositoryPath.trim()
                || input.repositoryPath.length > 4096)
            || proposed.method === "web_vendor_action"
              && !["status", "start", "login"].includes(String(input.action))
            || proposed.method === "web_vendor_conversation" &&
              (!["create", "list", "query", "repositories", "authorize", "title"].includes(String(input.action))
                || input.repositoryPath !== undefined
                  && (typeof input.repositoryPath !== "string" || input.repositoryPath.length > 4096)
                || input.conversationId !== undefined
                  && (typeof input.conversationId !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(input.conversationId)))
          ) {
            res.writeHead(422).end(); return
          }
          let reply: Result
          try {
            const value = proposed.method === "web_vendor_create"
              ? await web.createVendor(input.repositoryPath as string, input.extensionId)
              : proposed.method === "web_vendor_action"
                ? await web.vendorAction(input.extensionId, input.action as "status" | "start" | "login")
                : proposed.method === "web_vendor_open"
                  ? await web.openVendorPanel(input.extensionId, `http://127.0.0.1:${port.port}`)
                  : await web.vendorConversation(input.extensionId,
                    input.action as "create" | "list" | "query" | "repositories" | "authorize" | "title",
                    input.repositoryPath as string | undefined,
                    input.conversationId as string | undefined)
            reply = { value, error: null }
          } catch (cause) { reply = responseError(cause, "web_vendor") }
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff" })
          res.end(JSON.stringify(reply))
          return
        }
        if (!isRequest(proposed) || proposed.method === "shutdown" ||
          proposed.method === "vendor_conversation" || proposed.method === "panel_context" ||
          proposed.method.startsWith("models_") || proposed.method.startsWith("extension_")) {
          res.writeHead(403, { "Cache-Control": "no-store" }).end(); return
        }
        if (remoteClient && (!remoteMethods.has(proposed.method)
          || proposed.method === "open" && (proposed.secondary !== true
            || !proposed.viewId.startsWith("remote-mobile:"))
          || (proposed.method === "resync" || proposed.method === "page"
            || proposed.method === "release_view" || proposed.method === "composer_snapshot")
            && !remoteViews.has(proposed.viewId))) {
          res.writeHead(403, { "Cache-Control": "no-store" }).end(); return
        }
        let result: Result
        try {
          result = { value: await request(proposed), error: null }
          if (remoteClient && proposed.method === "open")
            remoteViews.add(proposed.viewId)
          else if (remoteClient && proposed.method === "release_view")
            remoteViews.delete(proposed.viewId)
        }
        catch (cause) { result = responseError(cause, proposed.method) }
        const body = JSON.stringify(result)
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff" })
        res.end(body)
        return
      }
      if (req.method !== "GET" || !endpoint || endpoint.includes("\0")) {
        res.writeHead(404).end(); return
      }
      const filename = resolve(root, endpoint)
      if (!filename.startsWith(root + sep)) { res.writeHead(404).end(); return }
      const content = await readFile(filename)
      res.writeHead(200, { "Content-Type": mime(filename), "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store" })
      res.end(content)
    } catch (cause) {
      const body = JSON.stringify(responseError(cause, "http"))
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" })
      res.end(body)
    }
  })
  await new Promise<void>((done, fail) => {
    server.once("error", fail)
    server.listen(lan ? remotePort : localPort, lan ? "0.0.0.0" : "127.0.0.1", done)
  })
  const address = server.address()
  if (!address || typeof address !== "object") throw Error("Chat Workspace HTTP port unavailable")
  return {
    url: `http://127.0.0.1:${address.port}${base}index.html`,
    ...(lan ? { remoteUrl: `http://${lan.ip}:${address.port}${lan.base}${remoteAssetRoute}/index.html` } : {}),
    emit(event) {
      const bytes = `data: ${JSON.stringify(event, (_key, value: unknown) =>
        typeof value === "bigint" ? (value <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(value) : value.toString()) : value)}\n\n`
      for (const socket of sockets) {
        if (!socket.write(bytes)) {
          // Backpressure is not silently converted into dropped agent events.
          // Close the stalled stream: the next connection rehydrates from DB.
          socket.end()
          sockets.delete(socket)
        }
      }
    },
    async close() {
      remoteViews.clear()
      for (const socket of sockets) socket.end()
      sockets.clear()
      if (!server.listening) return
      server.closeAllConnections()
      // A loopback listener may already be stopped after closeAllConnections()
      // drains the final EventSource. Closing twice must remain idempotent.
      if (!server.listening) return
      await new Promise<void>((done, fail) => server.close(cause =>
        cause && (cause as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
          ? fail(cause) : done()))
    },
  }
}
  return { openChatWorkspaceServer }
}
