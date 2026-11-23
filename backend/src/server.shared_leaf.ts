/** @shared-leaf-reason: Chat Workspace's Public backend/runtime and separately
 * source-pinned HTTP API must share exactly one loopback HTTP, SSE, routing,
 * Origin and connection-teardown owner. Both inject canonical
 * Desktop request parsing and error normalization, never duplicate policy.
 * @shared-leaf-alternatives: Public-to-Public runtime import couples
 * independent application lifetimes; copying HTTP guards would diverge. */
import type { IncomingMessage, Server, ServerResponse, createServer } from "node:http"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve, extname, sep } from "node:path"
import { networkInterfaces } from "node:os"
import type { DesktopRequest, HostEvent, ImageAttachment, Result, ProtocolError } from "@hh/desktop-protocol/types"
import type { ChatWorkspaceServer, PrivateSessionFrame, ChatPreparedModel, TrustedSessionSend } from "./server.contract.js"
import type { ReadonlyFolderEvent } from "./readonly_folder_event.js"
import type { BackendEventJournalPort } from "./event_journal.contract.js"

/** A history page is never journaled as a single oversized EventJournal event.
 * Fragment its original Result JSON for the one waiting HTTP caller only. */
const PAGE_SSE_FRAME_LIMIT = 1024 * 1024
const PAGE_PART_BYTES = 256 * 1024

async function writePageFrame(response: ServerResponse, frame: string): Promise<void> {
  if (Buffer.byteLength(frame, "utf8") > PAGE_SSE_FRAME_LIMIT)
    throw new Error("History page SSE frame exceeds 1 MiB")
  if (response.destroyed || response.writableEnded)
    throw new Error("History page SSE receiver disconnected")
  if (response.write(frame)) return
  // A false write is accepted into Node's buffer; wait for drain, never resend.
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      response.off("drain", drained)
      response.off("close", closed)
      response.off("error", failed)
    }
    const drained = () => { cleanup(); resolve() }
    const closed = () => { cleanup(); reject(new Error("History page SSE receiver disconnected")) }
    const failed = (cause: Error) => { cleanup(); reject(cause) }
    response.once("drain", drained)
    response.once("close", closed)
    response.once("error", failed)
    if (response.destroyed || response.writableEnded) closed()
  })
}

async function writeHistoryPageSse(response: ServerResponse, bodyJson: string): Promise<void> {
  const bytes = Buffer.from(bodyJson, "utf8")
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "X-Accel-Buffering": "no",
  })
  let count = 0
  for (let offset = 0; offset < bytes.length; offset += PAGE_PART_BYTES) {
    const part = bytes.subarray(offset, Math.min(offset + PAGE_PART_BYTES, bytes.length))
    await writePageFrame(response, `event: page-part\nid: ${count}\ndata: ${part.toString("base64")}\n\n`)
    count++
  }
  // A completion marker rejects truncated pages and enforces contiguous IDs.
  await writePageFrame(response, `event: page-end\nid: ${count}\ndata: ${count}:${bytes.length}\n\n`)
  response.end()
}

export type WorkspaceServerPorts = {
  createServer: typeof createServer
  normalize_error(cause: unknown, context: { source: string; operation: string }): ProtocolError
  isRequest(value: unknown): value is DesktopRequest
  /** Injectable only for tests that do not possess a physical LAN interface. */
  networkInterfaces?: typeof networkInterfaces
}

export function createWorkspaceServerOwner(ports: WorkspaceServerPorts) {
  const { createServer, normalize_error, isRequest } = ports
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
  // These are Chat Workspace commands, not Root Host capabilities. Root's
  // HTTP server authenticates and transports the request without reading or
  // changing repository permissions, or preparing a native Tool Executor.
  const workspaceOwnedMethods = new Set<DesktopRequest["method"]>([
    "get_access", "set_access", "set_permission", "get_filesystem_mode",
    "set_filesystem_mode", "get_host_loopback", "set_host_loopback",
    "get_read_only_folders", "set_read_only_folders", "send",
  ])
  function responseError(cause: unknown, operation: string): Result {
    return { value: null, error: normalize_error(cause, {
      source: "chat_workspace", operation,
    }) }
  }
  /** One HTTP/SSE owner. Local-only by default; explicit LAN access receives
   * a distinct network address and strictly scoped remote view identities. */
async function openChatWorkspaceServer(
  assets: string, request: (input: DesktopRequest) => Promise<unknown>,
  images?: {
    upload(conversationId: string, source: IncomingMessage): Promise<ImageAttachment>
    read(conversationId: string, id: string): Promise<{ bytes: Buffer; mime: string }>
  },
  explorer?: { list(conversationId: string, path: string): Promise<unknown> },
  auxiliary?: (req: IncomingMessage, res: ServerResponse, endpoint: string, url: URL) => Promise<boolean>,
  remote?: { lanIp: string; mobileAssets: string; port?: string },
  eventJournal?: BackendEventJournalPort,
  workspaceBridge?: (input: unknown) => Promise<unknown>,
  /** Opaque, already-validated Desktop request for the separate Chat owner. */
  workspaceRequest?: (request: DesktopRequest) => Promise<unknown>,
  /** Root-owned native Session admission for Chat's prepared model config. */
  trustedSessionSend?: TrustedSessionSend,
): Promise<ChatWorkspaceServer<HostEvent | ReadonlyFolderEvent>> {
  const base = "/"
  const root = resolve(assets)
  const remoteViews = new Set<string>()
  let lan: { ip: string; subnet: number; mask: number; root: string; base: string } | undefined
  const remotePort = remote?.port === undefined ? 0 : Number(remote.port)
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
      base: "/" }
  }
  const sockets = new Map<ServerResponse, "local" | "remote">()
  // One loopback Workspace consumer. The transport-only replay window
  // retains native packets and Root send_finished terminal markers in their
  // original order across socket disconnects. It is never a render/DB/event
  // journal and never authors native tool_result.
  let sessionEventSocket: ServerResponse | undefined
  let sessionEventHeartbeat: ReturnType<typeof setInterval> | undefined
  const maxSessionEventBytes = 16 * 1024 * 1024
  const sessionEventEpoch = randomBytes(16).toString("hex")
  let sessionEventSequence = 0
  let hadSessionSubscriber = false
  let sessionEventClosed = false
  let sessionEventReplayBytes = 0
  const sessionEventReplay: Array<{ sequence: number; frame: string; bytes: number }> = []
  let sessionEventBlocked = false
  let sessionEventPending: string[] = []
  let sessionEventPendingCursor = 0
  let sessionEventPendingBytes = 0
  const detachSessionSocket = (socket: ServerResponse) => {
    if (sessionEventSocket !== socket) return
    sessionEventSocket = undefined
    if (sessionEventHeartbeat) clearInterval(sessionEventHeartbeat)
    sessionEventHeartbeat = undefined
    sessionEventBlocked = false
    sessionEventPending = []
    sessionEventPendingCursor = 0
    sessionEventPendingBytes = 0
  }
  const flushSessionEvents = (socket: ServerResponse) => {
    if (sessionEventSocket !== socket || socket.destroyed || socket.writableEnded) return
    // A false write accepted the previous frame into Node's buffer. Only
    // drain grants more writes; never replay that accepted frame.
    sessionEventBlocked = false
    try {
      while (sessionEventPendingCursor < sessionEventPending.length) {
        const frame = sessionEventPending[sessionEventPendingCursor++]!
        sessionEventPendingBytes -= Buffer.byteLength(frame, "utf8")
        if (!socket.write(frame)) {
          sessionEventBlocked = true
          break
        }
      }
      if (sessionEventPendingCursor === sessionEventPending.length) {
        sessionEventPending = []
        sessionEventPendingCursor = 0
      } else if (sessionEventPendingCursor >= 64) {
        // Do not retain already-written frames in a long-running queue.
        sessionEventPending = sessionEventPending.slice(sessionEventPendingCursor)
        sessionEventPendingCursor = 0
      }
    } catch {
      detachSessionSocket(socket)
      socket.destroy()
    }
  }
  const sessionBufferFull = (bytes: number, type = "buffer_full") => ({
    source: "backend", operation: "session_stream", type,
    message: "Private Session event stream exceeds 16 MiB",
    data: [{ buffered_bytes: bytes, limit_bytes: maxSessionEventBytes }],
    causes: [],
  })
  const sessionCursor = (sequence: number) => sessionEventEpoch + "." + sequence
  const parseSessionCursor = (value: string): number | null => {
    if (value === "0") return 0
    if (!value.startsWith(sessionEventEpoch + ".")) return null
    const raw = value.slice(sessionEventEpoch.length + 1)
    if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null
    const number = Number(raw)
    return Number.isSafeInteger(number) && number <= sessionEventSequence ? number : null
  }
  const appendSessionReplay = (bodyJson: string) => {
    if (sessionEventSequence >= Number.MAX_SAFE_INTEGER)
      throw sessionBufferFull(sessionEventReplayBytes, "sequence_exhausted")
    const sequence = sessionEventSequence + 1
    const frame = "data: " + bodyJson + "\nid: " + sessionCursor(sequence) + "\n\n"
    const bytes = Buffer.byteLength(frame, "utf8")
    if (bytes > maxSessionEventBytes) throw sessionBufferFull(bytes, "payload_too_large")
    // While disconnected, dropping the oldest unacknowledged frame would
    // silently corrupt a Session. Fail closed instead. While connected, keep
    // a bounded recent replay window and make an old resume cursor a 409 gap.
    if (!sessionEventSocket || sessionEventSocket.destroyed || sessionEventSocket.writableEnded) {
      if (sessionEventReplayBytes + bytes > maxSessionEventBytes)
        throw sessionBufferFull(sessionEventReplayBytes + bytes)
    } else {
      while (sessionEventReplayBytes + bytes > maxSessionEventBytes) {
        const oldest = sessionEventReplay.shift()
        if (!oldest) break
        sessionEventReplayBytes -= oldest.bytes
      }
    }
    sessionEventSequence = sequence
    sessionEventReplay.push({ sequence, frame, bytes })
    sessionEventReplayBytes += bytes
    return frame
  }
  const writeSessionEvent = (socket: ServerResponse, frame: string) => {
    const bytes = Buffer.byteLength(frame, "utf8")
    const buffered = socket.writableLength + sessionEventPendingBytes + bytes
    if (buffered > maxSessionEventBytes) {
      detachSessionSocket(socket)
      socket.destroy()
      throw sessionBufferFull(buffered, bytes > maxSessionEventBytes ? "payload_too_large" : "buffer_full")
    }
    if (sessionEventBlocked) {
      sessionEventPending.push(frame)
      sessionEventPendingBytes += bytes
    } else {
      // A false return is ordinary flow control, NOT a failed/dropped write.
      sessionEventBlocked = !socket.write(frame)
    }
  }
  let eventJournalFailure: unknown = null
  const eventId = (sequence: string): string =>
    eventJournal!.streamEpoch + "." + sequence
  const parseAfter = (raw: string): string | null => {
    if (raw === "0") return "0"
    if (!eventJournal || !raw.startsWith(eventJournal.streamEpoch + "."))
      return null
    const sequence = raw.slice(eventJournal.streamEpoch.length + 1)
    return /^(0|[1-9][0-9]*)$/.test(sequence) && sequence.length <= 20
      ? sequence : null
  }
  const writeEvent = (socket: ServerResponse, bodyJson: string, id?: string) =>
    socket.write((id ? "id: " + id + "\n" : "") + "data: " + bodyJson + "\n\n")
  // A render/open event can contain a complete 120-row viewport, while the
  // durable sequence journal accepts only 1 MiB per record. Persist each
  // transport fragment separately and reconstruct the ORIGINAL HostEvent only
  // at the renderer boundary. Never split timeline mutations or DB cursors.
  const journalEventLimit = 1024 * 1024
  const journalFragmentBytes = 256 * 1024
  const serializedEvent = (event: unknown): string => JSON.stringify(event, (_key, value: unknown) =>
    typeof value === "bigint" ? (value >= BigInt(Number.MIN_SAFE_INTEGER)
      && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString()) : value)
  const eventFrames = (event: HostEvent | ReadonlyFolderEvent): unknown[] => {
    const bodyJson = serializedEvent(event)
    const payload = Buffer.from(bodyJson, "utf8")
    // Leave headroom for SSE id/data framing as well as Journal metadata.
    if (payload.length <= 768 * 1024) return [event]
    const id = randomBytes(16).toString("hex")
    const total = Math.ceil(payload.length / journalFragmentBytes)
    return Array.from({ length: total }, (_, index) => ({
      type: "hh_event_fragment", id, index, total, bytes: payload.length,
      data: payload.subarray(index * journalFragmentBytes,
        Math.min((index + 1) * journalFragmentBytes, payload.length)).toString("base64"),
    }))
  }
  const mime = (path: string): string => ({
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
    ".png": "image/png", ".json": "application/json; charset=utf-8",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json", ".webp": "image/webp",
  } as Record<string, string>)[extname(path)] ?? "application/octet-stream"

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const port = server.address()
      if (!port || typeof port !== "object") { res.writeHead(503).end(); return }
      const host = req.headers.host
      const localHost = `127.0.0.1:${port.port}`
      // Both private routes use the same loopback, owner and browser guards.
      // Session admission is independently addressed and calls Root Host
      // directly, without entering the Root -> Chat reverse-RPC queue.
      const sessionSend = url.pathname === "/v1/session/send"
      if (sessionSend || url.pathname === "/v1/workspace" && workspaceBridge) {
        const operation = sessionSend ? "session_send" : "workspace_http"
        const label = sessionSend ? "Session Send" : "Workspace HTTP"
        const headers = { "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
        const respond = (status: number, result: Result) => {
          res.writeHead(status, headers)
          res.end(serializedEvent(result))
        }
        const reject = (status: number, message: string) => respond(status, {
          value: null, error: { source: "backend", operation,
            type: "protocol_error", message, data: [], causes: [] },
        })
        const loopback = (address: string | undefined) =>
          address === "127.0.0.1" || address === "::ffff:127.0.0.1"
        if (host !== localHost || !loopback(req.socket.remoteAddress)
          || !loopback(req.socket.localAddress)) {
          reject(403, `${label} caller must be local loopback`)
          return
        }
        // These routes use the loopback transport boundary, not a bearer
        // header. Forwarded/X-Forwarded-* headers are never trusted.
        if (req.method !== "POST") {
          reject(405, `${label} accepts POST only`)
          return
        }
        if (req.headers.origin !== undefined || req.headers.referer !== undefined
          || Object.keys(req.headers).some(name => name.startsWith("sec-fetch-"))) {
          reject(403, `Browser requests cannot invoke ${label}`)
          return
        }
        const contentType = req.headers["content-type"]
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(contentType ?? "")) {
          reject(415, `${label} requires application/json UTF-8`)
          return
        }
        if (sessionSend && !trustedSessionSend) {
          reject(503, "Root Session Send admission is unavailable")
          return
        }
        const maxBytes = 16 * 1024 * 1024
        const declaredLength = req.headers["content-length"]
        if (declaredLength !== undefined && Number(declaredLength) > maxBytes) {
          req.resume()
          reject(413, `${label} JSON body exceeds 16 MiB`)
          return
        }
        let bytes = 0
        const chunks: Buffer[] = []
        try {
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            const part = Buffer.from(chunk)
            bytes += part.length
            if (bytes > maxBytes) {
              req.resume()
              reject(413, `${label} JSON body exceeds 16 MiB`)
              return
            }
            chunks.push(part)
          }
        } catch (cause) {
          respond(400, { value: null, error: normalize_error(cause, {
            source: "backend", operation: sessionSend ? "session_send_read" : "workspace_http_read",
          }) })
          return
        }
        let input: unknown
        try {
          input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
        } catch {
          reject(400, `${label} body must be valid UTF-8 JSON`)
          return
        }
        if (sessionSend) {
          if (input === null || typeof input !== "object" || Array.isArray(input)
            || Object.keys(input).sort().join(",") !== "model,request") {
            reject(400, "Session Send body requires exactly {request, model}")
            return
          }
          const packet = input as { request: unknown; model: unknown }
          if (!isRequest(packet.request) || packet.request.method !== "send"
            || packet.model === null || typeof packet.model !== "object"
            || Array.isArray(packet.model)) {
            reject(400, "Session Send requires a Send request and prepared model")
            return
          }
          // Native filesystem paths belong to the Root deployment, never
          // to the Chat machine. Do not admit paths supplied in an otherwise
          // valid model snapshot (including across remote HTTP deployment).
          const staticConfig = (packet.model as Record<string, unknown>).staticConfig
          const settings = staticConfig !== null && typeof staticConfig === "object"
            && !Array.isArray(staticConfig) ? staticConfig as Record<string, unknown> : null
          const protocol = settings?.protocol
          const runtime = settings?.runtime
          if (protocol !== null && typeof protocol === "object"
              && !Array.isArray(protocol) && Object.hasOwn(protocol, "registry_path")
            || runtime !== null && typeof runtime === "object"
              && !Array.isArray(runtime) && Object.hasOwn(runtime, "runtime_path")) {
            reject(400, "Chat cannot supply Root-local protocol or runtime filesystem paths")
            return
          }
          try {
            respond(200, { value: await trustedSessionSend!(packet.request,
              packet.model as ChatPreparedModel) ?? null, error: null })
          } catch (cause) {
            respond(200, { value: null, error: normalize_error(cause, {
              source: "backend", operation,
            }) })
          }
          return
        }
        if (input === null || typeof input !== "object" || Array.isArray(input)
          || !Object.hasOwn(input, "type")
          || typeof (input as { type: unknown }).type !== "string"
          || !["poll", "reply", "reverse", "event"].includes(
            (input as { type: string }).type)) {
          reject(400, "Workspace HTTP body has an unsupported message type")
          return
        }
        try {
          respond(200, { value: await workspaceBridge!(input) ?? null, error: null })
        } catch (cause) {
          respond(200, { value: null, error: normalize_error(cause, {
            source: "backend", operation: "workspace_http",
          }) })
        }
        return
      }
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
      if (endpoint === "session-events") {
        // The direct local Session stream denies browser navigation/fetch.
        if (!local || req.method !== "GET") { res.writeHead(404).end(); return }
        if (req.headers.origin !== undefined
          || req.headers.referer !== undefined
          || req.headers["sec-fetch-site"] !== undefined) {
          res.writeHead(403, { "Cache-Control": "no-store" }).end()
          return
        }
        if (sessionEventSocket) {
          res.writeHead(409, { "Cache-Control": "no-store", "X-HH-Session-Stream-State": "busy" }).end()
          return
        }
        const afterValues = url.searchParams.getAll("after")
        const header = req.headers["last-event-id"]
        if (afterValues.length > 1 || Array.isArray(header)
          || (typeof header === "string" && afterValues.length > 0 && header !== afterValues[0])) {
          res.writeHead(400, { "Cache-Control": "no-store" }).end()
          return
        }
        const rawCursor = afterValues.length ? afterValues[0] : header
        const after = rawCursor === undefined
          ? (hadSessionSubscriber ? null : 0) : parseSessionCursor(rawCursor)
        if (after === null || (sessionEventReplay.length
          && after < sessionEventReplay[0]!.sequence - 1)) {
          res.writeHead(409, { "Cache-Control": "no-store", "X-HH-Session-Stream-State": "gap" }).end()
          return
        }
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store", "Connection": "keep-alive",
          "X-Content-Type-Options": "nosniff", "X-Accel-Buffering": "no" })
        sessionEventSocket = res
        hadSessionSubscriber = true
        res.on("drain", () => flushSessionEvents(res))
        sessionEventBlocked = !res.write(": private session event stream\n\n")
        for (const packet of sessionEventReplay) {
          if (packet.sequence <= after) continue
          writeSessionEvent(res, packet.frame)
        }
        // Session can spend minutes waiting for a provider or user permission.
        // A comment keeps this private response active across HTTP idle
        // deadlines without creating an EventPort event or journal entry.
        sessionEventHeartbeat = setInterval(() => {
          if (sessionEventSocket !== res || res.destroyed || res.writableEnded) {
            detachSessionSocket(res)
            return
          }
          // When Node is backpressured there is already pending output.
          // Never push a heartbeat ahead of queued native Session frames.
          if (sessionEventBlocked || sessionEventPendingBytes > 0) return
          try {
            sessionEventBlocked = !res.write(": keepalive\n\n")
          } catch {
            detachSessionSocket(res)
            res.destroy()
          }
        }, 10_000)
        sessionEventHeartbeat.unref?.()
        res.once("close", () => detachSessionSocket(res))
        return
      }
      // Direct Root endpoints use the loopback/LAN route and Origin policy
      // above. No URL bearer or owner-token header is required.
      // A phone receives only the authored mobile bundle and an explicit
      // subset of Desktop operations. Desktop's local routes are unchanged.
      if (remoteClient && endpoint.startsWith("mobile/") && req.method === "GET") {
        const filename = resolve(lan!.root, endpoint.slice("mobile/".length))
        if (!filename.startsWith(lan!.root + sep)) { res.writeHead(404).end(); return }
        const content = await readFile(filename)
        res.setHeader?.("Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'")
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
      // Only the private loopback bearer owner (server/Gateway) may read the
      // canonical durable log. The LAN mobile bearer cannot access this route.
      if (endpoint === "events-after" && (!local || !eventJournal
        || req.method !== "GET")) {
        res.writeHead(404).end(); return
      }
      if (endpoint === "events-after" && req.method === "GET" && local && eventJournal) {
        if (eventJournalFailure) { res.writeHead(503).end(); return }
        const afters = url.searchParams.getAll("after")
        const limits = url.searchParams.getAll("limit")
        const after = afters.length === 0 ? "0"
          : afters.length === 1 ? parseAfter(afters[0]!) : null
        const limit = limits.length === 0 ? 64 : Number(limits[0])
        if (after === null || limits.length > 1 || !Number.isInteger(limit)
          || limit < 1 || limit > 512) { res.writeHead(400).end(); return }
        try {
          const replay = eventJournal.replay(after, limit)
          const payload = {
            streamId: eventJournal.streamId, streamEpoch: eventJournal.streamEpoch,
            headSequence: replay.headSequence,
            nextSequence: replay.nextSequence, hasMore: replay.hasMore,
            events: replay.events.map(row => ({
              id: eventId(row.sequence), sequence: row.sequence,
              messageId: row.messageId, bodyHash: row.bodyHash,
              bodyJson: row.bodyJson,
            })),
          }
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
          res.end(JSON.stringify(payload))
        } catch (cause) {
          res.writeHead((cause as { type?: string }).type === "future_cursor" ? 409 : 503)
          res.end()
        }
        return
      }
      if (endpoint === "events" && req.method === "GET") {
        if (local && eventJournal && eventJournalFailure) {
          res.writeHead(503).end(); return
        }
        let replay: ReturnType<BackendEventJournalPort["replay"]> | undefined
        if (local && eventJournal) {
          const afters = url.searchParams.getAll("after")
          const header = req.headers["last-event-id"]
          if (afters.length > 1 || Array.isArray(header)
            || typeof header === "string" && afters.length > 0
              && header !== afters[0]) {
            res.writeHead(400).end(); return
          }
          const raw = afters.length === 1 ? afters[0] : header
          if (raw !== undefined) {
            const after = parseAfter(raw)
            if (after === null) { res.writeHead(409).end(); return }
            try {
              replay = eventJournal.replay(after, 512)
              // Do not silently leap past a history gap. Use paginated JSON
              // replay first, then reconnect with a fully applied cursor.
              if (replay.hasMore) { res.writeHead(409).end(); return }
            } catch (cause) {
              res.writeHead((cause as { type?: string }).type === "future_cursor" ? 409 : 503)
              res.end(); return
            }
          }
        }
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store", "Connection": "keep-alive",
          "X-Content-Type-Options": "nosniff" })
        res.write(": chat workspace event stream\n\n")
        if (replay) {
          for (const row of replay.events) {
            if (!writeEvent(res, row.bodyJson, eventId(row.sequence))) {
              res.end()
              return
            }
          }
        }
        sockets.set(res, local ? "local" : "remote")
        // IncomingMessage 'close' means the GET request finished receiving;
        // it does not necessarily mean the outgoing EventSource has closed.
        res.once?.("close", () => sockets.delete(res))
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
        // Model administration belongs solely to Chat's own authenticated
        // loopback listener. Root never proxies or processes these commands.
        if (payload.request.method.startsWith("models_")) {
          res.writeHead(404, { "Cache-Control": "no-store" }).end()
          return
        }
        if (remoteClient && (!remoteMethods.has(payload.request.method)
          || payload.request.method === "open" && (payload.request.secondary !== true
            || !payload.request.viewId.startsWith("remote-mobile:"))
          || (payload.request.method === "resync" || payload.request.method === "page"
            || payload.request.method === "release_view" || payload.request.method === "composer_snapshot")
            && !remoteViews.has(payload.request.viewId))) {
          res.writeHead(403, { "Cache-Control": "no-store" }).end(); return
        }
        let result: Result
        try {
          result = { value: await (workspaceRequest && workspaceOwnedMethods.has(payload.request.method)
            ? workspaceRequest(payload.request) : request(payload.request)), error: null }
          if (remoteClient && payload.request.method === "open")
            remoteViews.add(payload.request.viewId)
          else if (remoteClient && payload.request.method === "release_view")
            remoteViews.delete(payload.request.viewId)
        }
        catch (cause) { result = responseError(cause, payload.request.method) }
        const body = JSON.stringify(result)
        if (payload.request.method === "page"
          && req.headers.accept?.split(",").some(value => value.trim().startsWith("text/event-stream"))) {
          // Page payloads can exceed the SQLite EventJournal's 1 MiB event
          // limit. Stream bounded transport fragments for THIS requested page,
          // not a new journal event or an unbounded DB read.
          try { await writeHistoryPageSse(res, body) }
          catch { res.destroy() }
          return
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff" })
        res.end(body)
        return
      }
      // The executable may attach private routes, after origin, remote-access
      // and managed-owner guards; remote clients cannot invoke them.
      if (local && auxiliary && await auxiliary(req, res, endpoint, url)) return
      if (req.method !== "GET" || !endpoint || endpoint.includes("\0")) {
        res.writeHead(404).end(); return
      }
      const filename = resolve(root, endpoint)
      if (!filename.startsWith(root + sep)) { res.writeHead(404).end(); return }
      let content: Buffer
      try { content = await readFile(filename) }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT"
          || (cause as NodeJS.ErrnoException).code === "ENOTDIR") {
          res.writeHead(404).end()
          return
        }
        throw cause
      }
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
    server.listen(lan ? remotePort : 0, lan ? "0.0.0.0" : "127.0.0.1", done)
  })
  const address = server.address()
  if (!address || typeof address !== "object") throw Error("Chat Workspace HTTP port unavailable")
  return {
    url: `http://127.0.0.1:${address.port}${base}index.html`,
    ...(lan ? { remoteUrl: `http://${lan.ip}:${address.port}${lan.base}mobile/index.html` } : {}),
    emit(event) {
      if (eventJournalFailure) throw eventJournalFailure
      for (const frame of eventFrames(event)) {
        let bodyJson: string
        let sequence: string | undefined
        if (eventJournal) {
          try {
            // Each committed frame is below the journal limit. Replay retains
            // the same ordered fragment sequence on transient SSE disconnects.
            const recorded = eventJournal.append(frame)
            sequence = recorded.sequence
            bodyJson = recorded.bodyJson
          } catch (cause) {
            eventJournalFailure = cause
            for (const socket of sockets.keys()) socket.end()
            sockets.clear()
            throw cause
          }
        } else bodyJson = serializedEvent(frame)
        if (Buffer.byteLength(bodyJson, "utf8") > journalEventLimit)
          throw new Error("Host event transport frame exceeds 1 MiB")
        for (const [socket, scope] of sockets) {
          const id = scope === "local" && sequence ? eventId(sequence) : undefined
          if (!writeEvent(socket, bodyJson, id)) {
            // Backpressure is not silently converted into dropped events.
            // Private loopback receivers can replay durable fragments.
            socket.end()
            sockets.delete(socket)
          }
        }
      }
    },
    emitSessionEvent(input: PrivateSessionFrame) {
      if (sessionEventClosed) throw new Error("Private Session event stream is closed")
      const socket = sessionEventSocket
      if (!hadSessionSubscriber) {
        throw new Error("Private Session event stream has no authenticated subscriber")
      }
      if (socket && (socket.destroyed || socket.writableEnded)) {
        if (socket) detachSessionSocket(socket)
      }
      // The terminal marker and native EventPort envelopes use the SAME
      // ordered replay buffer and Last-Event-ID cursor. Preserve original
      // native fields, including lossless bigint serialization.
      const bodyJson = JSON.stringify(input, (_key, value: unknown) => typeof value === "bigint"
        ? value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(value) : value.toString()
        : value)
      const frame = appendSessionReplay(bodyJson)
      try {
        if (sessionEventSocket) writeSessionEvent(sessionEventSocket, frame)
      } catch (cause) {
        if (sessionEventSocket) {
          const current = sessionEventSocket
          detachSessionSocket(current)
          current.destroy()
        }
        throw cause
      }
    },
    async close() {
      sessionEventClosed = true
      remoteViews.clear()
      for (const socket of sockets.keys()) socket.end()
      sockets.clear()
      if (sessionEventSocket) {
        const socket = sessionEventSocket
        detachSessionSocket(socket)
        socket.end()
      }
      sessionEventSocket = undefined
      sessionEventReplay.length = 0
      sessionEventReplayBytes = 0
      if (!server.listening) return
      server.closeAllConnections()
      // Closing active EventSource sockets can finish draining the listener
      // before close() is invoked. An already-closed listener is idempotent.
      if (!server.listening) return
      await new Promise<void>((done, fail) => server.close(cause =>
        cause && (cause as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
          ? fail(cause) : done()))
    },
  }
}
  return { openChatWorkspaceServer }
}
