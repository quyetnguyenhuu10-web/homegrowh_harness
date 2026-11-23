import { readFile, realpath } from "node:fs/promises"
import { extname, relative, resolve, sep } from "node:path"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { isRequest } from "@hh/desktop-protocol"

const media = new Map([
  [".html", "text/html; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"], [".mjs", "application/javascript; charset=utf-8"],
  [".png", "image/png"], [".svg", "image/svg+xml"], [".jpg", "image/jpeg"],
  [".webp", "image/webp"], [".ico", "image/x-icon"], [".woff2", "font/woff2"],
])
const fault = (operation, message) =>
  ({ source: "chat_workspace", operation, type: "protocol_error", message, data: [], causes: [] })
const json = (value) => JSON.stringify(value, (_key, item) =>
  typeof item === "bigint" ? (item >= BigInt(Number.MIN_SAFE_INTEGER)
    && item <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(item) : item.toString()) : item)

export const rendererPrefix = () => "/chat/"

export function createChatRendererHttp({ assets, request, fonts, images }) {
  const prefix = rendererPrefix()
  const subscriptions = new Set()
  const maxPendingSseBytes = 32 * 1024 * 1024
  const packet = (response, status, value, error = null) => {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
    response.end(json({ value, error }))
  }
  const event = value => {
    const frame = "data: " + json(value) + "\n\n"
    for (const stream of subscriptions) {
      if (stream.destroyed || stream.writableEnded) {
        subscriptions.delete(stream)
        continue
      }
      // Node's write(false) means NORMAL socket backpressure, not delivery
      // failure. Destroying the SSE reader on that return value dropped
      // native ToolRow updates and the final send_persisted/activity receipt;
      // the subsequent resync could repaint only a stale viewport. Keep the
      // queued frames in Node's ordered Writable buffer until drain, with a
      // hard per-client memory ceiling for genuinely stalled renderers.
      if (stream.writableLength + Buffer.byteLength(frame) > maxPendingSseBytes) {
        stream.destroy()
        continue
      }
      stream.write(frame)
    }
  }
  const handle = async (incoming, response) => {
    const origin = "http://" + incoming.headers.host
    const url = new URL(incoming.url ?? "/", origin)
    if (url.origin !== origin || !url.pathname.startsWith(prefix)) return false
    const path = url.pathname.slice(prefix.length)
    response.setHeader("Cache-Control", "no-store")
    response.setHeader("X-Content-Type-Options", "nosniff")
    response.setHeader("Referrer-Policy", "no-referrer")
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin")
    const type = incoming.method === "HEAD" ? "GET" : incoming.method
    const from = incoming.headers.origin
    if (from !== undefined && from !== origin || incoming.headers["sec-fetch-site"] === "cross-site") {
      packet(response, 403, null, fault("renderer", "Chat renderer request belongs to another origin"))
      return true
    }

    try {
      if (path === "events" && incoming.method === "GET") {
        if (subscriptions.size >= 64) {
          packet(response, 503, null, fault("events", "Chat renderer subscription limit reached"))
          return true
        }
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
          "X-Accel-Buffering": "no", "Cache-Control": "no-store, no-transform" })
        response.write(": connected\n\n")
        subscriptions.add(response)
        const pulse = setInterval(() => {
          if (response.destroyed || response.writableEnded || response.writableNeedDrain)
            return
          response.write(": heartbeat\n\n")
        }, 15000)
        pulse.unref()
        response.once("close", () => { clearInterval(pulse); subscriptions.delete(response) })
        return true
      }
      if (path === "api" && type === "POST") {
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(incoming.headers["content-type"] ?? "")) {
          packet(response, 415, null, fault("chat_request", "Chat request requires UTF-8 JSON"))
          return true
        }
        let bytes = 0
        const chunks = []
        for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length
          if (bytes > 16 * 1024 * 1024) {
            incoming.resume()
            packet(response, 413, null, fault("chat_request", "Chat request exceeds 16 MiB"))
            return true
          }
          chunks.push(chunk)
        }
        const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
        if (!isRequest(body?.request) || ["vendor_conversation", "panel_context", "shutdown"]
          .includes(body.request.method) || body.request.method.startsWith("models_")) {
          packet(response, 400, null, fault("chat_request", "Invalid renderer command"))
          return true
        }
        packet(response, 200, await request(body.request) ?? null)
        return true
      }
      if (path === "directory" && type === "GET") {
        packet(response, 200, await request({ method: "list_directory",
          conversationId: url.searchParams.get("conversationId"), path: url.searchParams.get("path") }))
        return true
      }
      if (["fonts", "font-upload", "font-assign"].includes(path) || path.startsWith("font/")) {
        if (await fonts(incoming, response, path, url)) return true
      }
      if (path.startsWith("image/") || path.startsWith("image-upload/")) {
        if (await images(incoming, response, path)) return true
      }
      const mime = media.get(extname(path))
      if (type === "GET" && mime && /^[\w.-]+(?:\/[\w.-]+)*$/.test(path)) {
        const directory = await realpath(assets)
        const file = await realpath(resolve(directory, path))
        const local = relative(directory, file)
        if (!local || local === ".." || local.startsWith(".." + sep))
          throw fault("renderer", "Requested file is outside Chat renderer assets")
        const buffer = await readFile(file)
        if (path === "index.html") response.setHeader("Content-Security-Policy",
          // Extension UI assets are served by their own Host-authorized
          // loopback ports. Keep the HTTP policy aligned with the embedded
          // HTML CSP; multiple CSP policies intersect, so a more restrictive
          // HTTP policy silently blocks embedded.css/embedded.js on load.
          "default-src 'none'; script-src 'self' http://127.0.0.1:*; "
          + "style-src 'self' 'unsafe-inline' http://127.0.0.1:*; "
          + "img-src 'self' data: blob: http://127.0.0.1:* https:; "
          + "font-src 'self' data: http://127.0.0.1:*; "
          + "connect-src 'self' http://127.0.0.1:*; object-src 'none'; "
          + "frame-src 'none'; base-uri 'none'; form-action 'self'; "
          + "frame-ancestors 'self'")
        response.writeHead(200, { "Content-Type": mime, "Content-Length": buffer.length })
        response.end(incoming.method === "HEAD" ? undefined : buffer)
        return true
      }
      packet(response, 404, null, fault("renderer", "Chat renderer endpoint not found"))
    } catch (cause) {
      if (response.headersSent) response.destroy()
      else {
        const error = is_hh_error(cause) ? cause : normalize_error(cause,
          { source: "chat_workspace", operation: "renderer_http" })
        packet(response, cause?.code === "ENOENT" ? 404 : 200, null, error)
      }
    }
    return true
  }
  return {
    prefix, handle, event,
    close() { for (const stream of subscriptions) stream.destroy() },
  }
}
