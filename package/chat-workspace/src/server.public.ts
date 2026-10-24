import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve, extname, sep } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { isRequest, type DesktopRequest, type HostEvent, type ImageAttachment, type Result } from "../../desktop_protocol/src/protocol.public.js"

export type ChatWorkspaceServer = {
  readonly url: string
  emit(event: HostEvent): void
  close(): Promise<void>
}

function responseError(cause: unknown, operation: string): Result {
  return { value: null, error: normalize_error(cause, {
    source: "chat_workspace", operation,
  }) }
}

/** Chat Workspace's private, loopback-only UI data channel: DB pages and events never traverse
 * Electron Main or its IPC bridge. A random per-launch bearer path protects
 * loopback requests from unrelated browser content.
 */
export async function openChatWorkspaceServer(
  assets: string, request: (input: DesktopRequest) => Promise<unknown>,
  images?: {
    upload(conversationId: string, source: IncomingMessage): Promise<ImageAttachment>
    read(conversationId: string, id: string): Promise<{ bytes: Buffer; mime: string }>
  },
): Promise<ChatWorkspaceServer> {
  const token = randomBytes(24).toString("hex")
  const base = `/${token}/`
  const root = resolve(assets)
  const sockets = new Set<ServerResponse>()
  const mime = (path: string): string => ({
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
    ".png": "image/png", ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2", ".ico": "image/x-icon",
  } as Record<string, string>)[extname(path)] ?? "application/octet-stream"

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (!(req.headers.host ?? "").startsWith("127.0.0.1:") || !url.pathname.startsWith(base)) {
        res.writeHead(404).end(); return
      }
      const origin = req.headers.origin
      if (origin && origin !== `http://${req.headers.host}`) {
        res.writeHead(403).end(); return
      }
      const endpoint = url.pathname.slice(base.length)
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
        if (!payload || typeof payload !== "object" || !("request" in payload) ||
          !isRequest(payload.request) || payload.request.method === "shutdown") {
          throw new Error("Unsupported Chat Workspace API request")
        }
        let result: Result
        try { result = { value: await request(payload.request), error: null } }
        catch (cause) { result = responseError(cause, payload.request.method) }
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
    server.listen(0, "127.0.0.1", done)
  })
  const address = server.address()
  if (!address || typeof address !== "object") throw Error("Chat Workspace HTTP port unavailable")
  return {
    url: `http://127.0.0.1:${address.port}${base}index.html`,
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
      for (const socket of sockets) socket.end()
      sockets.clear()
      if (!server.listening) return
      server.closeAllConnections()
      // Bun can mark a loopback server stopped while closeAllConnections()
      // drains the last EventSource. An already closed listener is idempotent.
      if (!server.listening) return
      await new Promise<void>((done, fail) => server.close(cause =>
        cause && (cause as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
          ? fail(cause) : done()))
    },
  }
}
