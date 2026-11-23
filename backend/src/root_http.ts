import { createHash, timingSafeEqual } from "node:crypto"
import { createReadStream } from "node:fs"
import { pipeline } from "node:stream/promises"
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createHttps, type ServerOptions as TlsOptions } from "node:https"

type Route = (input: unknown) => unknown | Promise<unknown>
type RootPorts = {
  listConversations: Route
  createConversation: Route
  readHistory: Route
  readSendStates: Route
  renameConversation: Route
  deleteConversation: Route
  send: Route
  control: Route
  enqueueInput: Route
  transcript: Route
  feedback: Route
  terminalOutput: Route
  terminalHistory: Route
  toolProgress: Route
  toolResult: Route
  uploadImage(conversationId: string, request: IncomingMessage): Promise<unknown>
  readImage(conversationId: string, imageId: string): Promise<{ bytes: Buffer; mime: string }>
  exportDatabase(conversationId: string): Promise<{ file: string; remove(): Promise<void> }>
  stream(after: string | undefined, response: ServerResponse): void
}
export type RootListener = {
  host: string
  port: number
  /** Optional on loopback; required for externally reachable HTTPS. */
  token?: string
  tls?: TlsOptions
}

const maxBodyBytes = 16 * 1024 * 1024
const loopback = new Set(["127.0.0.1", "::1"])
const invalid = (operation: string, type: string, message: string) =>
  ({ source: "root", operation, type, message, causes: [], data: [] })
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest()

export function rootJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint" ? item >= BigInt(Number.MIN_SAFE_INTEGER)
      && item <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(item) : item.toString() : item)
}

export async function openRootHttp(listener: RootListener, ports: RootPorts,
  normalize: (cause: unknown, context: { source: string; operation: string }) => { type: string }) {
  if (listener.token !== undefined && !/^[a-f0-9]{64}$/.test(listener.token))
    throw invalid("listen", "configuration_error", "Invalid Root API token")
  if (!Number.isInteger(listener.port) || listener.port < 0 || listener.port > 65535)
    throw invalid("listen", "configuration_error", "Root requires a valid listener port")
  if (!listener.tls && !loopback.has(listener.host))
    throw invalid("listen", "configuration_error", "Remote Root listeners require TLS")
  if (!loopback.has(listener.host) && !listener.token)
    throw invalid("listen", "configuration_error", "Remote Root HTTPS requires authentication")

  const tokenDigest = listener.token === undefined ? undefined : digest(listener.token)
  const streams = new Set<ServerResponse>()
  const reply = (response: ServerResponse, status: number, value: unknown, error: unknown) => {
    const body = rootJson({ value, error })
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": Buffer.byteLength(body),
    })
    response.end(body)
  }
  const routes = new Map<string, Route>([
    ["GET /v1/conversations", ports.listConversations],
    ["POST /v1/conversations", ports.createConversation],
    ["POST /v1/conversation/history", ports.readHistory],
    ["POST /v1/session/states", ports.readSendStates],
    ["POST /v1/conversation/title", ports.renameConversation],
    ["POST /v1/conversation/delete", ports.deleteConversation],
    ["POST /v1/session/send", ports.send],
    ["POST /v1/session/control", ports.control],
    ["POST /v1/session/input", ports.enqueueInput],
    ["POST /v1/session/transcript", ports.transcript],
    ["POST /v1/session/feedback", ports.feedback],
    ["POST /v1/conversation/terminal/output", ports.terminalOutput],
    ["POST /v1/conversation/terminal/history", ports.terminalHistory],
    ["POST /v1/tool/progress", ports.toolProgress],
    ["POST /v1/tool/result", ports.toolResult],
  ])
  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    const pathname = request.url ?? ""
    const credential = request.headers.authorization
    const validBearer = tokenDigest !== undefined && typeof credential === "string"
      && /^Bearer [a-f0-9]{64}$/.test(credential)
      && timingSafeEqual(digest(credential.slice(7)), tokenDigest)
    const local = listener.token === undefined && loopback.has(listener.host)
      && loopback.has(request.socket.remoteAddress ?? "")
      && loopback.has(request.socket.localAddress ?? "")
      && request.headers.host === `${listener.host}:${listener.port === 0
        ? request.socket.localPort : listener.port}`
      && request.headers.authorization === undefined
      && request.headers.origin === undefined
      && request.headers.referer === undefined
      && request.headers["sec-fetch-site"] === undefined
    if (!validBearer && !local) {
      response.setHeader("WWW-Authenticate", 'Bearer realm="Root API"')
      reply(response, 401, null, invalid("authenticate", "unauthorized",
        "Root API requires a trusted loopback process or authenticated HTTPS"))
      return
    }
    if (request.method === "GET" && pathname === "/session-events") {
      if (streams.size >= 32) {
        reply(response, 503, null, invalid("subscribe", "capacity", "Root event subscription capacity reached"))
        return
      }
      streams.add(response)
      response.once("close", () => streams.delete(response))
      const after = request.headers["last-event-id"]
      ports.stream(typeof after === "string" ? after : undefined, response)
      return
    }

    const database = /^\/v1\/conversation\/([a-zA-Z0-9_-]{1,160})\/database$/.exec(pathname)
    if (database && request.method === "GET") {
      const snapshot = await ports.exportDatabase(database[1]!)
      try {
        response.writeHead(200, { "Content-Type": "application/vnd.sqlite3",
          "Content-Disposition": 'attachment; filename="conversation.sqlite"',
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
        await pipeline(createReadStream(snapshot.file), response)
      } finally { await snapshot.remove() }
      return
    }
    const image = /^\/v1\/conversation\/([a-zA-Z0-9_-]{1,160})\/image(?:\/([0-9a-f]{64}))?$/.exec(pathname)
    if (image && request.method === "POST" && !image[2]) {
      if (request.headers["content-type"] !== "application/octet-stream") {
        reply(response, 415, null, invalid("image_upload", "protocol_error", "Image upload requires raw bytes"))
        return
      }
      reply(response, 200, await ports.uploadImage(image[1]!, request), null)
      return
    }
    if (image?.[2] && request.method === "GET") {
      const file = await ports.readImage(image[1]!, image[2])
      response.writeHead(200, { "Content-Type": file.mime, "Content-Length": file.bytes.length,
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" })
      response.end(file.bytes)
      return
    }
    const route = routes.get(String(request.method) + " " + pathname)
    if (!route) {
      reply(response, 404, null, invalid("route", "not_found", "Root API endpoint not found"))
      return
    }
    let input: unknown
    if (request.method === "POST") {
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) {
        reply(response, 415, null, invalid("request", "protocol_error", "Request requires UTF-8 JSON"))
        return
      }
      if (Number(request.headers["content-length"]) > maxBodyBytes) {
        request.resume()
        reply(response, 413, null, invalid("request", "request_too_large", "Request exceeds the JSON size limit"))
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const incoming of request.iterator({ destroyOnReturn: false })) {
        const chunk = Buffer.from(incoming)
        bytes += chunk.length
        if (bytes > maxBodyBytes) {
          request.resume()
          reply(response, 413, null, invalid("request", "request_too_large", "Request exceeds the JSON size limit"))
          return
        }
        chunks.push(chunk)
      }
      try {
        input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)))
      } catch {
        reply(response, 400, null, invalid("request", "validation_error", "Request body is not valid UTF-8 JSON"))
        return
      }
    }
    const value = await route(input)
    reply(response, pathname === "/v1/session/send" ? 202 : 200, value ?? null, null)
  }
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    void serve(request, response).catch(cause => {
      if (response.destroyed) return
      if (response.headersSent) { response.destroy(); return }
      const issue = normalize(cause, { source: "root", operation: "request" })
      const status = issue.type === "not_found" ? 404
        : issue.type === "invalid_cursor" || issue.type === "conflict" ? 409
        : issue.type === "validation_error" ? 400
        : issue.type === "capacity" || issue.type === "unavailable" ? 503 : 500
      reply(response, status, null, issue)
    })
  }
  const server = listener.tls
    ? createHttps({ minVersion: "TLSv1.2", ...listener.tls }, handle)
    : createHttp(handle)

  await new Promise<void>((resolve, reject) => {
    const error = (cause: Error) => reject(cause)
    server.once("error", error)
    server.listen(listener.port, listener.host, () => {
      server.removeListener("error", error)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw invalid("listen", "system_error", "Root listener has no TCP address")
  let closed: Promise<void> | undefined
  return {
    port: address.port,
    close() {
      return closed ??= new Promise<void>((resolve, reject) => {
        for (const stream of streams) stream.end()
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}
