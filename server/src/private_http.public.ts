import { createHash } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { TextDecoder } from "node:util"

/** The only identity at this ingress is produced by trusted bearer authentication. */
export type PrivateGatewayPrincipal = Readonly<{ userId: string; clientId: string }>

export type PrivateGatewayCommand =
  | Readonly<{ method: "cancel"; conversationId: string }>
  | Readonly<{ method: "pause"; conversationId: string; sendId: string }>
  | Readonly<{ method: "edit_draft"; conversationId: string; draftId: string; text: string }>
  | Readonly<{ method: "queue_draft"; conversationId: string;
    input: Readonly<{ id: string; conversationId: string; text: string }> }>
  | Readonly<{ method: "remove_draft"; conversationId: string; draftId: string }>
  | Readonly<{ method: "confirm_draft"; conversationId: string; draftId: string }>
  | Readonly<{ method: "send"; conversationId: string; input: Readonly<{
    type: "send"; id: string; conversationId: string; text: string
    items: Readonly<{ model_id: string; access: string }>
  }> }>

export type PrivateGatewayCommandRequest = Readonly<{
  requestId: string
  command: PrivateGatewayCommand
}>

export type PrivateGatewayReceiptLookup = Readonly<{
  requestId: string
  conversationId: string
  method: PrivateGatewayCommand["method"]
}>

export type PrivateGatewayEventRead = Readonly<{
  conversationId: string
  after?: string
  limit?: number
}>

export type PrivateGatewayEventAck = Readonly<{
  conversationId: string
  sequence: string
  bodyHash: string
}>

export type PrivateGatewaySendEvidenceQuery = Readonly<{
  conversationId: string
  sendId: string
}>
export type PrivateGatewayDraftEvidenceQuery = Readonly<{
  conversationId: string
  draftId: string
}>
export type PrivateGatewayViewScope = Readonly<{ conversationId: string; viewId: string }>
export type PrivateGatewayViewPage = PrivateGatewayViewScope & Readonly<{
  page: Readonly<{ type: "page"; requestId: number; direction: "older" | "newer" }>
}>
export type PrivateGatewayViewHandlers = Readonly<{
  open(principal: PrivateGatewayPrincipal, input: Readonly<{
    conversationId: string
  }>): unknown | Promise<unknown>
  resync(principal: PrivateGatewayPrincipal, input: PrivateGatewayViewScope): unknown | Promise<unknown>
  page(principal: PrivateGatewayPrincipal, input: PrivateGatewayViewPage): unknown | Promise<unknown>
  release(principal: PrivateGatewayPrincipal, input: PrivateGatewayViewScope): unknown | Promise<unknown>
}>

export type PrivateGatewayHttpOptions = Readonly<{
  port?: number
  /**
   * Server owner authenticates a raw bearer token and binds its principal.
   * The owner must perform constant-time secret comparison when appropriate.
   * Never log or echo the token.
   */
  authenticate(token: string): PrivateGatewayPrincipal | null
  /** Returned value is the real application admission result, NOT a Session state. */
  submit(principal: PrivateGatewayPrincipal, request: PrivateGatewayCommandRequest): Promise<unknown>
  /**
   * Optional read-only receipt; its implementation must enforce persistent
   * user/device ownership. The second argument retains the V0 requestId
   * contract; the third is a server-derived scope from the FIRST validated
   * admission, never supplied by GET query parameters or an untrusted route.
   * Two-argument callbacks remain compatible (they ignore the third arg).
   * HTTP also restricts reads to IDs seen by that principal on this listener;
   * no receipt is synthesized on a cache miss.
   */
  receipt?(principal: PrivateGatewayPrincipal, requestId: string,
    lookup: PrivateGatewayReceiptLookup): Promise<unknown>
  /** Server owner performs persistent principal/device/conversation authorization. */
  events?(principal: PrivateGatewayPrincipal, query: PrivateGatewayEventRead): unknown | Promise<unknown>
  /** Only a durable, hash-checked delivery ACK from the server owner may succeed. */
  eventAck?(principal: PrivateGatewayPrincipal, request: PrivateGatewayEventAck): unknown | Promise<unknown>
  /** Server-owned read-only Backend source proof, scoped to an admitted Send ID. */
  sendEvidence?(principal: PrivateGatewayPrincipal,
    query: PrivateGatewaySendEvidenceQuery): unknown | Promise<unknown>
  /** Authoritative Native proof only; never treats a Draft queue receipt as inclusion. */
  draftEvidence?(principal: PrivateGatewayPrincipal,
    query: PrivateGatewayDraftEvidenceQuery): unknown | Promise<unknown>
  /** Server-generated private View IDs; all callbacks re-authorize device/conversation. */
  views?: PrivateGatewayViewHandlers
  maxBodyBytes?: number
}>

export type PrivateGatewayHttpListener = Readonly<{
  /** Exact literal loopback listener URL; derived from bound socket only. */
  url: string
  /** Graceful, idempotent shutdown. Does not cancel already dispatched work. */
  close(): Promise<void>
}>

type ParsedCommand =
  | { status: "valid"; request: PrivateGatewayCommandRequest }
  | { status: "invalid" }
  | { status: "unsupported" }
type ParsedBody =
  | { status: "valid"; value: unknown }
  | { status: "invalid" }
  | { status: "oversized" }

const LOOPBACK_HOST = "127.0.0.1"
const DEFAULT_BODY_BYTES = 64 * 1024
const MAX_TRACKED_IDS = 65_536
const MAX_EVENT_QUERY_BYTES = 2048
const MAX_EVENT_SEQUENCE = (1n << 64n) - 1n
const MAX_SSE_STREAMS = 32
const SSE_PAGE_LIMIT = 512
const SSE_POLL_MS = 350
const SSE_DRAIN_TIMEOUT_MS = 3000
const SSE_HEARTBEAT_MS = 15000
const SSE_MAX_EVENT_BYTES = 1024 * 1024
const SSE_MAX_PAGE_BYTES = 8 * 1024 * 1024
const encoder = new TextDecoder("utf-8", { fatal: true })

function validId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256)
    return false
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit < 32 || unit === 127) return false
  }
  return true
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every(key => keys.includes(key))
}
function validDraftId(value: unknown): value is string {
  if (!validId(value) || Buffer.byteLength(value, "utf8") > 256)
    return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}
function validDraftText(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")
    || Buffer.byteLength(value, "utf8") > 65536) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

/** V0 Send only: reject unknown composer/identity fields before gateway admission. */
function parseSend(command: Record<string, unknown>): Extract<PrivateGatewayCommand, {
  method: "send"
}> | null {
  if (!exactKeys(command, ["method", "conversationId", "input"])
    || !object(command.input)) return null
  const input = command.input
  if (!exactKeys(input, ["type", "id", "conversationId", "text", "items"])
    || input.type !== "send" || input.conversationId !== command.conversationId
    || typeof input.id !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.id)
    || typeof input.text !== "string" || !input.text.trim()
    || input.text.includes("\0") || Buffer.byteLength(input.text, "utf8") > 32 * 1024
    || !object(input.items)
    || !exactKeys(input.items, ["model_id", "access"])) return null
  // JSON serialization replaces unmatched UTF-16 surrogates, changing the
  // SHA-256 preimage. Reject rather than silently mutating the user's prompt.
  for (let index = 0; index < input.text.length; index++) {
    const unit = input.text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = input.text.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return null
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return null
  }
  const selections = input.items
  for (const key of ["model_id", "access"] as const) {
    const text = selections[key]
    if (!validId(text) || text.trim() !== text) return null
  }
  return {
    method: "send", conversationId: command.conversationId as string,
    input: { type: "send", id: input.id, conversationId: input.conversationId as string,
      text: input.text, items: {
        model_id: selections.model_id as string,
        access: selections.access as string,
      } },
  }
}

/** Reject every caller-controlled scope or priority field, including nested extras. */
function parseCommand(value: unknown): ParsedCommand {
  if (!object(value) || !exactKeys(value, ["requestId", "command"])
    || !validId(value.requestId) || !object(value.command))
    return { status: "invalid" }

  const command = value.command
  if (typeof command.method !== "string")
    return { status: "invalid" }
  if (command.method !== "cancel" && command.method !== "pause"
    && command.method !== "edit_draft" && command.method !== "send"
    && command.method !== "queue_draft" && command.method !== "remove_draft"
    && command.method !== "confirm_draft")
    return { status: "unsupported" }
  if (!validId(command.conversationId))
    return { status: "invalid" }

  let verified: PrivateGatewayCommand
  if (command.method === "cancel") {
    if (!exactKeys(command, ["method", "conversationId"]))
      return { status: "invalid" }
    verified = { method: "cancel", conversationId: command.conversationId }
  } else if (command.method === "pause") {
    if (!exactKeys(command, ["method", "conversationId", "sendId"])
      || !validId(command.sendId))
      return { status: "invalid" }
    verified = { method: "pause", conversationId: command.conversationId,
      sendId: command.sendId }
  } else if (command.method === "edit_draft") {
    if (!exactKeys(command, ["method", "conversationId", "draftId", "text"])
      || !validId(command.draftId) || typeof command.text !== "string")
      return { status: "invalid" }
    verified = { method: "edit_draft", conversationId: command.conversationId,
      draftId: command.draftId, text: command.text }
  } else if (command.method === "queue_draft") {
    if (!exactKeys(command, ["method", "conversationId", "input"])
      || !object(command.input)
      || !exactKeys(command.input, ["id", "conversationId", "text"])
      || command.input.conversationId !== command.conversationId
      || !validDraftId(command.input.id)
      || !validDraftText(command.input.text)
      || Buffer.byteLength(JSON.stringify(command.input), "utf8") > 64 * 1024)
      return { status: "invalid" }
    verified = { method: "queue_draft", conversationId: command.conversationId,
      input: { id: command.input.id, conversationId: command.conversationId,
        text: command.input.text } }
  } else if (command.method === "remove_draft" || command.method === "confirm_draft") {
    if (!exactKeys(command, ["method", "conversationId", "draftId"])
      || !validDraftId(command.draftId))
      return { status: "invalid" }
    verified = command.method === "confirm_draft"
      ? { method: "confirm_draft", conversationId: command.conversationId,
        draftId: command.draftId }
      : { method: "remove_draft", conversationId: command.conversationId,
        draftId: command.draftId }
  } else {
    const send = parseSend(command)
    if (!send) return { status: "invalid" }
    verified = send
  }
  return {
    status: "valid",
    request: { requestId: value.requestId, command: verified },
  }
}

function decimalSequence(value: unknown, zeroAllowed: boolean): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)
    && value.length <= 20 && (zeroAllowed || value !== "0")
    && BigInt(value) <= MAX_EVENT_SEQUENCE
}

function parseEventReadQuery(raw: string): PrivateGatewayEventRead | null {
  if (raw.length === 0 || raw.length > MAX_EVENT_QUERY_BYTES) return null
  const fields = new Map<string, string>()
  for (const part of raw.split("&")) {
    const separator = part.indexOf("=")
    if (separator < 1 || part.indexOf("=", separator + 1) !== -1) return null
    let key: string
    let value: string
    try {
      key = decodeURIComponent(part.slice(0, separator).replace(/\+/g, " "))
      value = decodeURIComponent(part.slice(separator + 1).replace(/\+/g, " "))
    } catch { return null }
    if ((key !== "conversationId" && key !== "after" && key !== "limit")
      || fields.has(key)) return null
    fields.set(key, value)
  }
  const conversationId = fields.get("conversationId")
  if (!validId(conversationId)) return null
  const after = fields.get("after")
  if (after !== undefined && !decimalSequence(after, true)) return null
  const limitText = fields.get("limit")
  if (limitText !== undefined && (!/^[1-9][0-9]*$/.test(limitText)
    || limitText.length > 3 || Number(limitText) > 512)) return null
  return {
    conversationId,
    ...(after !== undefined ? { after } : {}),
    ...(limitText !== undefined ? { limit: Number(limitText) } : {}),
  }
}

function parseSendEvidenceQuery(raw: string): PrivateGatewaySendEvidenceQuery | null {
  if (!raw || raw.length > MAX_EVENT_QUERY_BYTES) return null
  const entries = raw.split("&")
  if (entries.length !== 2) return null
  const fields = new Map<string, string>()
  for (const part of entries) {
    const separator = part.indexOf("=")
    if (separator < 1 || part.indexOf("=", separator + 1) !== -1) return null
    let key: string, value: string
    try {
      key = decodeURIComponent(part.slice(0, separator).replace(/\+/g, " "))
      value = decodeURIComponent(part.slice(separator + 1).replace(/\+/g, " "))
    } catch { return null }
    if ((key !== "conversationId" && key !== "sendId") || fields.has(key)) return null
    fields.set(key, value)
  }
  const conversationId = fields.get("conversationId")
  const sendId = fields.get("sendId")
  if (!validId(conversationId) || typeof sendId !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sendId)) return null
  return { conversationId, sendId }
}

function parseDraftEvidenceQuery(raw: string): PrivateGatewayDraftEvidenceQuery | null {
  if (!raw || raw.length > MAX_EVENT_QUERY_BYTES) return null
  const fields = new Map<string, string>()
  const entries = raw.split("&")
  if (entries.length !== 2) return null
  for (const part of entries) {
    const separator = part.indexOf("=")
    if (separator < 1 || part.indexOf("=", separator + 1) !== -1) return null
    let key: string, value: string
    try {
      key = decodeURIComponent(part.slice(0, separator).replace(/\+/g, " "))
      value = decodeURIComponent(part.slice(separator + 1).replace(/\+/g, " "))
    } catch { return null }
    if ((key !== "conversationId" && key !== "draftId") || fields.has(key)) return null
    fields.set(key, value)
  }
  const conversationId = fields.get("conversationId")
  const draftId = fields.get("draftId")
  if (!validId(conversationId) || !validDraftId(draftId)) return null
  return { conversationId, draftId }
}

function parseEventAck(value: unknown): PrivateGatewayEventAck | null {
  if (!object(value) || !exactKeys(value, ["conversationId", "sequence", "bodyHash"])
    || !validId(value.conversationId) || !decimalSequence(value.sequence, false)
    || typeof value.bodyHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.bodyHash))
    return null
  return { conversationId: value.conversationId, sequence: value.sequence,
    bodyHash: value.bodyHash }
}

type StreamDelivery = Readonly<{
  sequence: string
  sourceId: string
  sourceSequence: string
  messageId: string
  bodyHash: string
  bodyJson: string
}>

type StreamPage = Readonly<{
  streamEpoch: string
  headSequence: string
  nextSequence: string
  hasMore: boolean
  events: readonly StreamDelivery[]
}>

/** The stream resumes an exact authorized client sequence, never a backend ID. */
function parseStreamQuery(request: IncomingMessage, rawQuery: string): PrivateGatewayEventRead | null {
  const query = parseEventReadQuery(rawQuery)
  if (!query || query.limit !== undefined || countRawHeader(request, "last-event-id") > 1)
    return null
  const header = request.headers["last-event-id"]
  if (header !== undefined && (typeof header !== "string" || !decimalSequence(header, true)))
    return null
  if (query.after !== undefined && header !== undefined && query.after !== header)
    return null
  const after = query.after ?? header
  if (after === undefined) return null
  return { conversationId: query.conversationId, after, limit: SSE_PAGE_LIMIT }
}

function unsafeEventContent(value: unknown, depth = 0): boolean {
  if (depth > 48) return true
  if (typeof value === "string")
    return /https?:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\//i.test(value)
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value))
    return value.some(item => unsafeEventContent(item, depth + 1))
  return Object.entries(value as Record<string, unknown>).some(([key, item]) =>
    /^(authorization|hostAuthorization|apiKey|accessToken|refreshToken|password|secret|modelGrant)$/i
      .test(key) || unsafeEventContent(item, depth + 1))
}

/** Verify the complete, bounded immutable outbox page BEFORE emitting any SSE frame. */
function validatedStreamPage(value: unknown, after: string, epoch: string | null): StreamPage | null {
  if (!object(value) || !exactKeys(value,
    ["streamEpoch", "headSequence", "nextSequence", "hasMore", "events"])
    || !validId(value.streamEpoch) || epoch !== null && epoch !== value.streamEpoch
    || !decimalSequence(value.headSequence, true)
    || !decimalSequence(value.nextSequence, false)
    || typeof value.hasMore !== "boolean"
    || !Array.isArray(value.events) || value.events.length > SSE_PAGE_LIMIT)
    return null
  const head = BigInt(value.headSequence)
  const cursor = BigInt(after)
  if (head < cursor) return null
  const events: StreamDelivery[] = []
  let pageBytes = 0
  for (const candidate of value.events) {
    if (!object(candidate) || !exactKeys(candidate,
      ["sequence", "sourceId", "sourceSequence", "messageId", "bodyHash", "bodyJson"])
      || !decimalSequence(candidate.sequence, false)
      || BigInt(candidate.sequence) !== cursor + BigInt(events.length) + 1n
      || !validId(candidate.sourceId) || !validId(candidate.messageId)
      || !decimalSequence(candidate.sourceSequence, false)
      || typeof candidate.bodyHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/.test(candidate.bodyHash)
      || typeof candidate.bodyJson !== "string")
      return null
    const bodyBytes = Buffer.byteLength(candidate.bodyJson, "utf8")
    pageBytes += bodyBytes
    if (bodyBytes > SSE_MAX_EVENT_BYTES || pageBytes > SSE_MAX_PAGE_BYTES
      || "sha256:" + createHash("sha256").update(candidate.bodyJson, "utf8").digest("hex")
        !== candidate.bodyHash)
      return null
    try {
      const body: unknown = JSON.parse(candidate.bodyJson)
      if (!object(body) || unsafeEventContent(body)) return null
    } catch { return null }
    events.push({
      sequence: candidate.sequence,
      sourceId: candidate.sourceId, sourceSequence: candidate.sourceSequence,
      messageId: candidate.messageId, bodyHash: candidate.bodyHash,
      bodyJson: candidate.bodyJson,
    })
  }
  const last = cursor + BigInt(events.length)
  if (last > head || BigInt(value.nextSequence) !== last + 1n
    || value.hasMore !== (last < head)
    || value.hasMore && events.length === 0)
    return null
  return {
    streamEpoch: value.streamEpoch, headSequence: value.headSequence,
    nextSequence: value.nextSequence, hasMore: value.hasMore, events,
  }
}

const STREAM_ABORTED = Symbol("stream_aborted")

async function waitOrAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T | typeof STREAM_ABORTED> {
  if (signal.aborted) return STREAM_ABORTED
  let cancel!: () => void
  const aborted = new Promise<typeof STREAM_ABORTED>(resolve => {
    cancel = () => resolve(STREAM_ABORTED)
    signal.addEventListener("abort", cancel, { once: true })
  })
  try { return await Promise.race([task, aborted]) }
  finally { signal.removeEventListener("abort", cancel) }
}

function streamSleep(signal: AbortSignal, ms: number): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (awake: boolean) => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener("abort", aborted)
      resolve(awake)
    }
    const aborted = () => finish(false)
    signal.addEventListener("abort", aborted, { once: true })
    timer = setTimeout(() => finish(true), ms)
  })
}

/** A slow receiver either drains within a bounded timeout or is disconnected. */
function streamDrain(response: ServerResponse, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || response.destroyed || response.writableEnded)
    return Promise.resolve(false)
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (drained: boolean) => {
      if (timer) clearTimeout(timer)
      response.off("drain", onDrain)
      response.off("close", onClose)
      response.off("error", onClose)
      signal.removeEventListener("abort", onClose)
      resolve(drained)
    }
    const onDrain = () => finish(true)
    const onClose = () => finish(false)
    response.on("drain", onDrain)
    response.on("close", onClose)
    response.on("error", onClose)
    signal.addEventListener("abort", onClose, { once: true })
    timer = setTimeout(() => finish(false), SSE_DRAIN_TIMEOUT_MS)
  })
}

async function streamWrite(response: ServerResponse, signal: AbortSignal, frame: string): Promise<boolean> {
  if (signal.aborted || response.destroyed || response.writableEnded) return false
  try {
    return response.write(frame) || await streamDrain(response, signal)
  } catch { return false }
}

function sendJson(response: ServerResponse, status: number, value: unknown,
  extraHeaders: Readonly<Record<string, string>> = {}): void {
  if (response.writableEnded || response.destroyed) return
  let body: string | undefined
  try { body = JSON.stringify(value) }
  catch { /* Do not leak arbitrary backend exception or invalid payload. */ }
  if (body === undefined) {
    status = 502
    body = '{"error":"invalid_upstream_response"}'
  }
  const bytes = Buffer.from(body, "utf8")
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(bytes.byteLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'",
    ...extraHeaders,
  })
  response.end(bytes)
}

function reject(response: ServerResponse, status: number, reason: string,
  extraHeaders?: Readonly<Record<string, string>>) {
  sendJson(response, status, { error: reason }, extraHeaders)
}

async function readBoundedBody(request: IncomingMessage, maxBodyBytes: number): Promise<ParsedBody> {
  const contentLength = request.headers["content-length"]
  if (typeof contentLength === "string") {
    if (!/^[0-9]+$/.test(contentLength))
      return { status: "invalid" }
    if (BigInt(contentLength) > BigInt(maxBodyBytes)) {
      request.resume()
      return { status: "oversized" }
    }
  }
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of request) {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += piece.byteLength
      if (bytes > maxBodyBytes) {
        request.resume()
        return { status: "oversized" }
      }
      chunks.push(piece)
    }
    if (bytes === 0) return { status: "invalid" }
    return { status: "valid", value: JSON.parse(encoder.decode(Buffer.concat(chunks, bytes))) as unknown }
  } catch {
    return { status: "invalid" }
  }
}

function hasRawHeader(request: IncomingMessage, name: string): boolean {
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) return true
  }
  return false
}

function countRawHeader(request: IncomingMessage, name: string): number {
  let count = 0
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) count++
  }
  return count
}

function bearerPrincipal(request: IncomingMessage,
  authenticate: PrivateGatewayHttpOptions["authenticate"]): PrivateGatewayPrincipal | null {
  if (countRawHeader(request, "authorization") !== 1) return null
  const authorization = request.headers.authorization
  if (typeof authorization !== "string" || authorization.length > 4103) return null
  const match = /^Bearer ([A-Za-z0-9._~+/-]+={0,})$/i.exec(authorization)
  if (!match) return null
  try {
    const principal = authenticate(match[1]!)
    if (!principal || !validId(principal.userId) || !validId(principal.clientId))
      return null
    return Object.freeze({ userId: principal.userId, clientId: principal.clientId })
  } catch {
    // Fail closed, without echoing tokens or a sensitive auth exception.
    return null
  }
}

function receiptPath(path: string): string | null {
  if (!path.startsWith("/v1/receipts/")) return null
  const raw = path.slice("/v1/receipts/".length)
  if (!raw || raw.includes("/") || raw.includes("\\")) return null
  try {
    const decoded = decodeURIComponent(raw)
    return validId(decoded) && !decoded.includes("/") && !decoded.includes("\\")
      && !decoded.includes("?") && !decoded.includes("#") ? decoded : null
  } catch { return null }
}
function viewPath(path: string): Readonly<{ viewId: string; action: "resync" | "page" | "release" }> | null {
  const match = /^\/v1\/views\/(view-[a-f0-9-]{36})(?:\/(resync|page))?$/.exec(path)
  if (!match) return null
  return { viewId: match[1]!,
    action: match[2] === "resync" || match[2] === "page" ? match[2] : "release" }
}
function viewQuery(raw: string): string | null {
  if (!raw || raw.length > MAX_EVENT_QUERY_BYTES || !raw.startsWith("conversationId=")
    || raw.includes("&")) return null
  let conversationId: string
  try { conversationId = decodeURIComponent(raw.slice("conversationId=".length)) }
  catch { return null }
  return validId(conversationId) ? conversationId : null
}
function viewBody(value: unknown, page: false): Readonly<{ conversationId: string }> | null
function viewBody(value: unknown, page: true): Readonly<{
  conversationId: string
  page: Readonly<{ type: "page"; requestId: number; direction: "older" | "newer" }>
}> | null
function viewBody(value: unknown, page: boolean) {
  if (!object(value) || !exactKeys(value, page ? ["conversationId", "page"] : ["conversationId"])
    || !validId(value.conversationId)) return null
  if (!page) return { conversationId: value.conversationId }
  const data = value.page
  if (!object(data) || !exactKeys(data, ["type", "requestId", "direction"])
    || data.type !== "page" || typeof data.requestId !== "number"
    || !Number.isSafeInteger(data.requestId)
    || (data.direction !== "older" && data.direction !== "newer")) return null
  return { conversationId: value.conversationId,
    page: { type: "page" as const, requestId: data.requestId,
      direction: data.direction } }
}
function viewFailure(response: ServerResponse, cause: unknown): void {
  const type = typeof cause === "object" && cause !== null && "type" in cause
    ? (cause as { type?: unknown }).type : null
  // A disconnected native request is AMBIGUOUS, not invalid/not-found.
  // Never trick the client into assuming it is safe to retry a mutation.
  if (type === "unknown_outcome" || type === "backend_error")
    return reject(response, 502, "view_outcome_unknown")
  if (type === "view_busy") return reject(response, 409, "view_busy")
  if (type === "invalid_argument") return reject(response, 400, "invalid_view_request")
  if (type === "view_unavailable") return reject(response, 409, "view_unavailable")
  // No principal/ID existence oracle; foreign device and missing view
  // intentionally share the same 404.
  return reject(response, 404, "view_unavailable")
}

function receiptKey(principal: PrivateGatewayPrincipal, requestId: string): string {
  return JSON.stringify([principal.userId, principal.clientId, requestId])
}

/**
 * Start a private HTTP ingress on the literal IPv4 loopback interface only.
 * Host/Origin cannot select a bind address, principal, priority or backend.
 * No CORS, TLS, remote interface, dispatch retry or synthesized ACK.
 * The optional SSE endpoint is a pure read of the SAME authorized outbox.
 */
export async function startPrivateGatewayHttp(
  options: PrivateGatewayHttpOptions,
): Promise<PrivateGatewayHttpListener> {
  if (!options || typeof options.authenticate !== "function"
    || typeof options.submit !== "function"
    || (options.receipt !== undefined && typeof options.receipt !== "function")
    || (options.events !== undefined && typeof options.events !== "function")
    || (options.eventAck !== undefined && typeof options.eventAck !== "function")
    || (options.sendEvidence !== undefined && typeof options.sendEvidence !== "function")
    || (options.draftEvidence !== undefined && typeof options.draftEvidence !== "function")
    || (options.views !== undefined
      && (!options.views || typeof options.views.open !== "function"
        || typeof options.views.page !== "function"
        || typeof options.views.resync !== "function"
        || typeof options.views.release !== "function")))
    throw new TypeError("Private HTTP requires trusted authenticate and submit callbacks")

  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new RangeError("Private HTTP port must be an integer between 0 and 65535")
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_BODY_BYTES
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1
    || maxBodyBytes > 16 * 1024 * 1024)
    throw new RangeError("Private HTTP maxBodyBytes must be between 1 and 16777216")

  // Security boundary: this index is ONLY a short-lived access filter, not a
  // durable receipt store or authoritative idempotency ledger.
  const admitted = new Map<string, Readonly<{
    lookup: PrivateGatewayReceiptLookup
    commandFingerprint: string
  }>>()
  const eventStreams = new Map<ServerResponse, AbortController>()
  let activePort = -1
  let closing = false
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      reject(response, 500, "internal_error")
    })
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 15_000
  server.keepAliveTimeout = 1_000
  server.maxHeadersCount = 64
  server.on("checkContinue", (_request, response) => {
    reject(response, 417, "expectation_failed")
  })
  server.on("upgrade", (_request, socket) => {
    socket.destroy()
  })

  async function streamEvents(principal: PrivateGatewayPrincipal,
    query: PrivateGatewayEventRead, response: ServerResponse): Promise<void> {
    if (eventStreams.size >= MAX_SSE_STREAMS)
      return reject(response, 503, "event_stream_capacity")
    const controller = new AbortController()
    const signal = controller.signal
    const disconnected = () => controller.abort()
    eventStreams.set(response, controller)
    response.on("close", disconnected)
    response.on("error", disconnected)
    let cursor = query.after!
    let streamEpoch: string | null = null
    let lastHeartbeat = Date.now()
    try {
      let first = true
      for (;;) {
        if (closing || signal.aborted) break
        // Read-only authorized projection. No SSE ID can ACK, settle or
        // mutate a Session; the separate /v1/events/ack path remains required.
        const raw = await waitOrAbort(Promise.resolve().then(() => options.events!(principal, {
          conversationId: query.conversationId, after: cursor, limit: SSE_PAGE_LIMIT,
        })), signal)
        if (raw === STREAM_ABORTED) break
        const page = validatedStreamPage(raw, cursor, streamEpoch)
        if (!page) {
          if (first && !signal.aborted) reject(response, 502, "events_unavailable")
          else response.destroy()
          break
        }
        streamEpoch = page.streamEpoch
        if (first) {
          if (closing || signal.aborted) break
          first = false
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'none'",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
          })
          if (!await streamWrite(response, signal, ": gateway delivery stream\n\n")) {
            response.destroy()
            break
          }
        }
        for (const event of page.events) {
          // JSON escaping prevents an arbitrary body from adding an SSE id:
          // control line. The sequence is the CLIENT delivery sequence.
          // Include the SERVER-owned outbox epoch so clients can detect a
          // replaced SQLite journal despite a reused decimal SSE ID. The
          // original immutable bodyJson/bodyHash are never rewritten.
          const frame = "id: " + event.sequence + "\ndata: "
            + JSON.stringify({ streamEpoch: page.streamEpoch, ...event }) + "\n\n"
          if (!await streamWrite(response, signal, frame)) {
            response.destroy()
            return
          }
          cursor = event.sequence
        }
        if (page.hasMore) continue // Never silently truncate a 512+ page.
        if (!await streamSleep(signal, SSE_POLL_MS)) break
        if (Date.now() - lastHeartbeat >= SSE_HEARTBEAT_MS) {
          if (!await streamWrite(response, signal, ": heartbeat\n\n")) {
            response.destroy()
            break
          }
          lastHeartbeat = Date.now()
        }
      }
    } catch {
      if (!signal.aborted) {
        if (response.headersSent) response.destroy()
        else reject(response, 502, "events_unavailable")
      }
    } finally {
      controller.abort()
      eventStreams.delete(response)
      response.off("close", disconnected)
      response.off("error", disconnected)
      if (!response.destroyed && !response.writableEnded) response.end()
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (closing) return reject(response, 503, "server_closing")
    if (countRawHeader(request, "host") !== 1
      || request.headers.host !== LOOPBACK_HOST + ":" + activePort)
      return reject(response, 421, "invalid_host")
    // A page opened in a browser must not use an existing local bearer token
    // against this non-CORS endpoint; fail closed even for same-origin Origin.
    if (hasRawHeader(request, "origin"))
      return reject(response, 403, "origin_forbidden")
    // Never use req.headers.host as URL base; reject absolute-form proxy paths.
    const target = request.url
    if (!target || !target.startsWith("/") || target.startsWith("//")
      || target.includes("#"))
      return reject(response, 404, "not_found")

    const queryStart = target.indexOf("?")
    const path = queryStart === -1 ? target : target.slice(0, queryStart)

    const health = path === "/health"
    const command = path === "/v1/commands"
    const events = options.events !== undefined && path === "/v1/events"
    const eventStream = options.events !== undefined && path === "/v1/events/stream"
    const eventAck = options.eventAck !== undefined && path === "/v1/events/ack"
    const sendEvidence = options.sendEvidence !== undefined && path === "/v1/sends/evidence"
    const draftEvidence = options.draftEvidence !== undefined && path === "/v1/drafts/evidence"
    const newView = options.views !== undefined && path === "/v1/views"
    const existingView = options.views ? viewPath(path) : null
    const receiptId = options.receipt ? receiptPath(path) : null
    if ((!events && !eventStream && !sendEvidence && !draftEvidence
      && existingView?.action !== "resync" && queryStart !== -1)
      || (!health && !command && !events && !eventStream && !eventAck
        && !sendEvidence && !draftEvidence && !newView && existingView === null
        && receiptId === null))
      return reject(response, 404, "not_found")
    const requiredMethod = command || eventAck || newView
      || existingView?.action === "page" ? "POST"
      : existingView?.action === "release" ? "DELETE" : "GET"
    if (request.method !== requiredMethod)
      return reject(response, 405, "method_not_allowed", { Allow: requiredMethod })
    if (health)
      return sendJson(response, 200, { status: "ready", scope: "local_only" })

    const principal = bearerPrincipal(request, options.authenticate)
    if (!principal)
      return reject(response, 401, "unauthorized", { "WWW-Authenticate": "Bearer" })

    if (existingView?.action === "resync") {
      if (hasRawHeader(request, "transfer-encoding")
        || request.headers["content-length"] !== undefined
          && request.headers["content-length"] !== "0")
        return reject(response, 400, "invalid_view_query")
      const conversationId = viewQuery(queryStart < 0 ? "" : target.slice(queryStart + 1))
      if (!conversationId) return reject(response, 400, "invalid_view_query")
      try {
        const value = await options.views!.resync(principal, {
          conversationId, viewId: existingView.viewId,
        })
        if (value === null || value === undefined)
          return reject(response, 409, "view_unavailable")
        return sendJson(response, 200, value)
      } catch (cause) { return viewFailure(response, cause) }
    }

    if (events || eventStream) {
      if (hasRawHeader(request, "transfer-encoding")
        || (request.headers["content-length"] !== undefined
          && request.headers["content-length"] !== "0"))
        return reject(response, 400, "invalid_events_query")
      if (eventStream) {
        const query = parseStreamQuery(request,
          queryStart === -1 ? "" : target.slice(queryStart + 1))
        if (!query) return reject(response, 400, "invalid_events_query")
        return streamEvents(principal, query, response)
      }
      const query = parseEventReadQuery(queryStart === -1 ? "" : target.slice(queryStart + 1))
      if (!query) return reject(response, 400, "invalid_events_query")
      try {
        const value = await options.events!(principal, query)
        if (value === undefined || value === null)
          return reject(response, 502, "events_unavailable")
        return sendJson(response, 200, value)
      } catch {
        return reject(response, 502, "events_unavailable")
      }
    }

    if (sendEvidence) {
      if (hasRawHeader(request, "transfer-encoding")
        || (request.headers["content-length"] !== undefined
          && request.headers["content-length"] !== "0"))
        return reject(response, 400, "invalid_send_evidence_query")
      const query = parseSendEvidenceQuery(
        queryStart === -1 ? "" : target.slice(queryStart + 1))
      if (!query) return reject(response, 400, "invalid_send_evidence_query")
      try {
        const value = await options.sendEvidence!(principal, query)
        if (value === undefined || value === null)
          return reject(response, 404, "send_not_found")
        return sendJson(response, 200, value)
      } catch {
        return reject(response, 502, "send_evidence_unavailable")
      }
    }

    if (draftEvidence) {
      if (hasRawHeader(request, "transfer-encoding")
        || (request.headers["content-length"] !== undefined
          && request.headers["content-length"] !== "0"))
        return reject(response, 400, "invalid_draft_evidence_query")
      const query = parseDraftEvidenceQuery(
        queryStart === -1 ? "" : target.slice(queryStart + 1))
      if (!query) return reject(response, 400, "invalid_draft_evidence_query")
      try {
        const value = await options.draftEvidence!(principal, query)
        if (value === undefined || value === null)
          return reject(response, 404, "draft_not_found")
        return sendJson(response, 200, value)
      } catch {
        return reject(response, 502, "draft_evidence_unavailable")
      }
    }

    if (receiptId !== null) {
      const admission = admitted.get(receiptKey(principal, receiptId))
      if (!admission)
        return reject(response, 404, "receipt_not_found")
      try {
        const value = await options.receipt!(principal, receiptId, admission.lookup)
        if (value === undefined || value === null)
          return reject(response, 404, "receipt_not_found")
        return sendJson(response, 200, value)
      } catch {
        return reject(response, 502, "receipt_unavailable")
      }
    }

    const contentType = request.headers["content-type"]
    if (typeof contentType !== "string"
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType))
      return reject(response, 415, "unsupported_media_type")

    const payload = await readBoundedBody(request, maxBodyBytes)
    if (payload.status === "oversized")
      return reject(response, 413, "body_too_large")
    if (payload.status === "invalid")
      return reject(response, 400, "invalid_json")
    if (newView || existingView) {
      const page = existingView?.action === "page"
      const input = page ? viewBody(payload.value, true) : viewBody(payload.value, false)
      if (!input) return reject(response, 400, "invalid_view_body")
      try {
        let result: unknown
        if (newView) result = await options.views!.open(principal, {
          conversationId: input.conversationId,
        })
        else if (existingView?.action === "page") {
          const pageInput = viewBody(payload.value, true)
          if (!pageInput)
            return reject(response, 400, "invalid_view_body")
          result = await options.views!.page(principal, {
            conversationId: pageInput.conversationId, viewId: existingView.viewId,
            page: pageInput.page,
          })
        } else result = await options.views!.release(principal, {
          conversationId: input.conversationId, viewId: existingView!.viewId,
        })
        if (result === undefined || result === null)
          return reject(response, 409, "view_unavailable")
        return sendJson(response, newView ? 201 : 200, result)
      } catch (cause) { return viewFailure(response, cause) }
    }
    if (eventAck) {
      const ack = parseEventAck(payload.value)
      if (!ack) return reject(response, 400, "invalid_event_ack")
      try {
        const value = await options.eventAck!(principal, ack)
        if (value === undefined || value === null)
          return reject(response, 502, "event_ack_unavailable")
        return sendJson(response, 200, value)
      } catch {
        return reject(response, 502, "event_ack_unavailable")
      }
    }
    const parsed = parseCommand(payload.value)
    if (parsed.status === "unsupported")
      return reject(response, 404, "unknown_command_method")
    if (parsed.status === "invalid")
      return reject(response, 400, "invalid_command")

    // Admission is owner-indexed before calling the async application port:
    // an ambiguous callback failure cannot open a receipt to another user.
    const ownership = receiptKey(principal, parsed.request.requestId)
    const commandFingerprint = JSON.stringify(parsed.request.command)
    const previous = admitted.get(ownership)
    if (previous && previous.commandFingerprint !== commandFingerprint)
      return reject(response, 409, "request_id_conflict")
    if (!previous) {
      if (admitted.size >= MAX_TRACKED_IDS)
        return reject(response, 503, "receipt_index_full")
      admitted.set(ownership, {
        lookup: Object.freeze({
          requestId: parsed.request.requestId,
          conversationId: parsed.request.command.conversationId,
          method: parsed.request.command.method,
        }),
        commandFingerprint,
      })
    }
    try {
      const result = await options.submit(principal, parsed.request)
      if (result === undefined || result === null)
        return reject(response, 502, "submit_unavailable")
      // Accepted into the server application, NOT a finished Session/backend
      // operation. The actual JSON is the callback's exact admission receipt.
      return sendJson(response, 202, result)
    } catch {
      // Do not guess rejected vs already-applied after a failed callback.
      return reject(response, 502, "submit_unavailable")
    }
  }

  try {
    await new Promise<void>((resolve, rejectStart) => {
      const failStart = (error: Error) => {
        server.off("listening", listenReady)
        rejectStart(error)
      }
      const listenReady = () => {
        server.off("error", failStart)
        resolve()
      }
      server.once("error", failStart)
      server.once("listening", listenReady)
      server.listen(port, LOOPBACK_HOST)
    })
  } catch (error) {
    server.close()
    throw error
  }

  const address = server.address()
  if (!address || typeof address === "string"
    || (address as AddressInfo).address !== LOOPBACK_HOST) {
    server.close()
    throw new Error("Private HTTP listener is not bound to IPv4 loopback")
  }
  activePort = address.port
  const url = "http://" + LOOPBACK_HOST + ":" + activePort
  let closePromise: Promise<void> | null = null

  return {
    url,
    close(): Promise<void> {
      if (closePromise) return closePromise
      closing = true
      // SSE keeps active responses open indefinitely. Cancel every poll/drain
      // and close every owned socket BEFORE awaiting the HTTP listener.
      for (const [response, controller] of eventStreams) {
        controller.abort()
        response.destroy()
      }
      closePromise = new Promise<void>((resolve, rejectClose) => {
        server.close(error => {
          admitted.clear()
          if (error) rejectClose(error)
          else resolve()
        })
      })
      return closePromise
    },
  }
}
