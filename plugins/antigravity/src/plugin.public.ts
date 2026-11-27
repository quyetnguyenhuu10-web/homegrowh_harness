import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import { createAuthManager, ANTIGRAVITY_IDE_USER_AGENT, REFRESH_LEAD_MS } from "./auth.js"
import { DATA_DIR, ensureLocalCredential, hasLocalKey, readLocalKey } from "./local-key.js"
import { readAntigravityQuota, type QuotaResult } from "./quota.js"
import { extensionModels } from "./models.js"
import { openPanel, closePanel, closeAllPanels } from "./panel.js"
import { cleanJSONSchemaForAntigravity } from "./schema.js"

// Public orchestration for Antigravity translation, gateway and plugin lifecycle.
type Json = Record<string, any>
type ResponsesEvent = Json

// Known upstream IDs are an extension-owned snapshot. They are not a claim
// that a specific OAuth account currently has quota or access to each model.
export const MODEL_IDS = Object.freeze({
  "gemini-4-carbon-high": "gemini-4-carbon-high(high)",
  "gemini-4-carbon-medium": "gemini-4-carbon-medium(medium)",
  "gemini-4-carbon-low": "gemini-4-carbon-low(low)",
  "gemini-4-argon-high": "gemini-4-argon-high(high)",
  "gemini-4-argon-medium": "gemini-4-argon-medium(medium)",
  "gemini-4-argon-low": "gemini-4-argon-low(low)",
  "gemini-3.8-flash-high": "gemini-3.8-flash-high(high)",
  "gemini-3.8-flash-medium": "gemini-3.8-flash-medium(medium)",
  "gemini-3.8-flash-low": "gemini-3.8-flash-low(low)",
  "gemini-3.7-flash-high": "gemini-3.7-flash-tiered(high)",
  "gemini-3.7-flash-medium": "gemini-3.7-flash-tiered(medium)",
  "gemini-3.7-flash-low": "gemini-3.7-flash-tiered(low)",
  "gemini-3.6-flash-high": "gemini-3.6-flash-tiered(high)",
  "gemini-3.6-flash-medium": "gemini-3.6-flash-tiered(medium)",
  "gemini-3.6-flash-low": "gemini-3.6-flash-tiered(low)",
  "gemini-3.1-pro-high": "gemini-pro-agent",
  "gemini-3.1-pro-low": "gemini-3.1-pro-low(low)",
  "gemini-3.7-flash": "gemini-3.7-flash-tiered(medium)",
  "claude-sonnet-5-5-high": "claude-sonnet-5-5-high(high)",
  "claude-sonnet-5-5-medium": "claude-sonnet-5-5-medium(medium)",
  "claude-sonnet-5-5-low": "claude-sonnet-5-5-low(low)",
  "claude-opus-5-5-high": "claude-opus-5-5-high(high)",
  "claude-opus-5-5-medium": "claude-opus-5-5-medium(medium)",
  "claude-opus-5-5-low": "claude-opus-5-5-low(low)",
  "claude-sonnet-4-6": "claude-sonnet-4-6",
  "claude-opus-4-6-thinking": "claude-opus-4-6-thinking",
  "gpt-oss-120b-medium": "gpt-oss-120b-medium",
} as const)

// Preserve the upstream model IDs from 9Router's Antigravity registry. A single
// harness model_id exposes all of its supported reasoning levels.
const MODEL_TIERS: Record<string, { default: string; variants: Record<string, string> }> = {
  "gemini-4-carbon": { default: "medium", variants: {
    low: MODEL_IDS["gemini-4-carbon-low"], medium: MODEL_IDS["gemini-4-carbon-medium"],
    high: MODEL_IDS["gemini-4-carbon-high"] } },
  "gemini-4-argon": { default: "medium", variants: {
    low: MODEL_IDS["gemini-4-argon-low"], medium: MODEL_IDS["gemini-4-argon-medium"],
    high: MODEL_IDS["gemini-4-argon-high"] } },
  "gemini-3.8-flash": { default: "medium", variants: {
    low: MODEL_IDS["gemini-3.8-flash-low"], medium: MODEL_IDS["gemini-3.8-flash-medium"],
    high: MODEL_IDS["gemini-3.8-flash-high"] } },
  "gemini-3.7-flash": { default: "medium", variants: {
    low: MODEL_IDS["gemini-3.7-flash-low"], medium: MODEL_IDS["gemini-3.7-flash-medium"],
    high: MODEL_IDS["gemini-3.7-flash-high"] } },
  "gemini-3.6-flash": { default: "medium", variants: {
    low: MODEL_IDS["gemini-3.6-flash-low"], medium: MODEL_IDS["gemini-3.6-flash-medium"],
    high: MODEL_IDS["gemini-3.6-flash-high"] } },
  "gemini-3.1-pro": { default: "high", variants: {
    low: MODEL_IDS["gemini-3.1-pro-low"], high: MODEL_IDS["gemini-3.1-pro-high"] } },
  "claude-sonnet-5-5": { default: "high", variants: {
    low: MODEL_IDS["claude-sonnet-5-5-low"], medium: MODEL_IDS["claude-sonnet-5-5-medium"],
    high: MODEL_IDS["claude-sonnet-5-5-high"] } },
  "claude-opus-5-5": { default: "high", variants: {
    low: MODEL_IDS["claude-opus-5-5-low"], medium: MODEL_IDS["claude-opus-5-5-medium"],
    high: MODEL_IDS["claude-opus-5-5-high"] } },
}

function resolveModel(model: string, effort: unknown): { id: string; thinkingLevel?: string } {
  const localModel = model.replace(/^antigravity\//, "")
  const tier = MODEL_TIERS[localModel]
  if (tier) {
    const level = effort === undefined ? tier.default : effort
    if (typeof level !== "string" || !Object.hasOwn(tier.variants, level))
      invalid("Unsupported reasoning effort for Antigravity model", [{ model, effort: level }])
    return { id: tier.variants[level], thinkingLevel: level }
  }
  if (effort !== undefined)
    invalid("Model does not support a reasoning effort override", [{ model, effort }])
  const upstream = MODEL_IDS[localModel as keyof typeof MODEL_IDS]
  if (!upstream) invalid("Unsupported Antigravity model", [{ model }])
  return { id: upstream }
}

function invalid(message: string, data: Json[] = []): never {
  throw { source: "antigravity", operation: "translate_request", type: "validation_error",
    message, data, causes: [] }
}

function parseJson(value: unknown): any {
  if (typeof value !== "string") return value
  try { return JSON.parse(value) } catch { return value }
}

const functionName = (name: string) => {
  const cleaned = name.replace(/[^a-zA-Z0-9_.:\-]/g, "_").slice(0, 64)
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : "_" + cleaned.slice(0, 63)
}

function partsForContent(content: unknown): Json[] {
  if (typeof content === "string") return [{ text: content }]
  if (!Array.isArray(content)) {
    if (content == null) return []
    invalid("Responses message content must be text or an array")
  }
  const parts: Json[] = []
  for (const item of content) {
    if (!item || typeof item !== "object") invalid("Invalid Responses content item")
    if (item.type === "input_text" || item.type === "output_text" || item.type === "text") {
      if (typeof item.text !== "string") invalid("Invalid text content")
      parts.push({ text: item.text })
    } else if (item.type === "input_image") {
      const source = item.image_url
      if (typeof source !== "string" || !source.startsWith("data:"))
        invalid("Antigravity requires an inline data: image URL; external image URLs are unsupported")
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z0-9+/=]+)$/i.exec(source)
      if (!match) invalid("Invalid inline image data URL")
      parts.push({ inlineData: { mimeType: match[1], data: match[2] } })
    } else invalid("Unsupported Responses message content type", [{ type: item.type ?? null }])
  }
  return parts
}

function numericSessionId(owner: string): string {
  return BigInt("0x" + createHash("sha256").update(owner).digest("hex").slice(0, 13)).toString()
}

function stableUuid(owner: string): string {
  const hash = createHash("sha256").update(owner).digest("hex")
  return [hash.slice(0, 8), hash.slice(8, 12), "5" + hash.slice(13, 16),
    "a" + hash.slice(17, 20), hash.slice(20, 32)].join("-")
}

// 9Router open-sse/executors/antigravity.js: generateProjectId(), used when
// account credentials do not contain a Code Assist project ID.
function generateProjectId(): string {
  const adj = ["useful", "bright", "swift", "calm", "bold"][Math.floor(Math.random() * 5)]
  const noun = ["fuze", "wave", "spark", "flow", "core"][Math.floor(Math.random() * 5)]
  return `${adj}-${noun}-${randomUUID().slice(0, 5)}`
}

function normalizeGeminiContents(items: Json[]): Json[] {
  const result: Json[] = []
  for (const item of items) {
    const previous = result.at(-1)
    if (previous && previous.role === item.role) previous.parts.push(...item.parts)
    else result.push({ role: item.role, parts: [...item.parts] })
  }
  return result
}

export function toAntigravityRequest(input: Json, { projectId, model, sessionId }:
    { projectId: string | null; model: string; sessionId: string }): Json {
  if (!sessionId || typeof model !== "string")
    invalid("Antigravity request is missing model or conversation identity")
  const selection = resolveModel(model, input?.reasoning?.effort)
  // 9Router strips the (tier) routing suffix from the Google model ID.
  const upstreamModel = selection.id.replace(/\([^()]+\)$/, "")
  if (!Array.isArray(input?.input)) invalid("Responses input must be an array")

  const contents: Json[] = []
  const system: string[] = []
  const callNames = new Map<string, string>()
  if (typeof input.instructions === "string" && input.instructions)
    system.push(input.instructions)
  for (const item of input.input) {
    if (!item || typeof item !== "object") invalid("Invalid Responses input item")
    if (item.type === "function_call") {
      if (typeof item.call_id !== "string" || typeof item.name !== "string")
        invalid("Function call is missing call_id or name")
      const name = functionName(item.name)
      callNames.set(item.call_id, name)
      const part: Json = { functionCall: {
        id: item.call_id, name, args: parseJson(item.arguments || "{}") } }
      if (typeof item.thought_signature === "string") part.thoughtSignature = item.thought_signature
      contents.push({ role: "model", parts: [part] })
      continue
    }
    if (item.type === "function_call_output") {
      const name = callNames.get(item.call_id)
      if (!name) invalid("Orphaned function_call_output lacks a previous matching function_call",
        [{ call_id: item.call_id }])
      // Gemini requires an object-valued functionResponse. Keep correlation there,
      // but deliver string outputs as a sibling text part, not a serialized Struct
      // field. Do not parse JSON-looking text or unescape literal backslashes.
      const textOutput = typeof item.output === "string"
      const parts: Json[] = [{ functionResponse: {
        id: item.call_id, name, response: textOutput
          ? { output_location: "following_text_part" }
          : { result: item.output } } }]
      if (textOutput) parts.push({ text: item.output })
      contents.push({ role: "user", parts })
      continue
    }
    if (item.type && item.type !== "message") invalid("Unsupported Responses input item", [{ type: item.type }])
    if (item.role === "system" || item.role === "developer") {
      const parts = partsForContent(item.content)
      if (parts.some(part => typeof part.text !== "string"))
        invalid("System and developer instructions must be text")
      system.push(parts.map(part => part.text).join("\n"))
      continue
    }
    const role = item.role === "assistant" ? "model" : item.role === "user" ? "user" : null
    if (!role) invalid("Unsupported Responses input role", [{ role: item.role ?? null }])
    const parts = partsForContent(item.content)
    if (parts.length) contents.push({ role, parts })
  }
  if (!contents.length) invalid("Antigravity request has no content")
  const tools: Json[] = []
  if (input.tools !== undefined) {
    if (!Array.isArray(input.tools)) invalid("Responses tools must be an array")
    const declared = new Set<string>()
    const functions: Json[] = []
    for (const tool of input.tools) {
      if (tool?.type !== "function" || typeof tool.name !== "string")
        invalid("Unsupported tool type for Antigravity", [{ type: tool?.type ?? null }])
      const name = functionName(tool.name)
      if (declared.has(name)) invalid("Tool names collide after Gemini function-name sanitization", [{ name }])
      declared.add(name)
      functions.push({ name, description: tool.description || "",
        parameters: cleanJSONSchemaForAntigravity(
          tool.parameters || { type: "object", properties: {} }) })
    }
    if (functions.length) tools.push({ functionDeclarations: functions })
  }
  const normalizedContents = normalizeGeminiContents(contents)
  const request: Json = { contents: normalizedContents, sessionId: numericSessionId(sessionId),
    ...(system.length ? { systemInstruction: { parts: [{ text: system.join("\n\n") }] } } : {}),
    ...(tools.length ? { tools, toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } } : {}),
    generationConfig: { maxOutputTokens: 16384,
      ...(selection.thinkingLevel ? { thinkingConfig: {
        thinkingLevel: selection.thinkingLevel, includeThoughts: true
      } } : {}) } }
  // Antigravity agent path deliberately omits requestType: "agent".
  const sessionUuid = stableUuid(sessionId)
  const step = Math.max(1, normalizedContents.length * 2 - 1)
  return { project: projectId || generateProjectId(), model: upstreamModel, userAgent: "antigravity",
    requestId: `agent/${sessionUuid}/${Date.now()}/${randomUUID()}/${step}`, request }
}

/** Adapt Gemini's streamGenerateContent chunks into the canonical Responses SSE
 * already understood by session_runtime_v2 and Chat Workspace. */
export function createResponseTranslator() {
  const responseId = "resp_" + randomUUID().replaceAll("-", "")
  const textId = "msg_" + randomUUID().replaceAll("-", "")
  let created = false, finished = false, text = "", usage: Json | undefined
  let incompleteReason: string | null = null
  let count = 0
  const calls: Json[] = []
  const emitCreated = (): ResponsesEvent[] => {
    if (created) return []
    created = true
    return [{ type: "response.created", response: { id: responseId, status: "in_progress", output: [] } }]
  }
  return {
    onChunk(chunk: Json): ResponsesEvent[] {
      if (finished) return []
      const events = emitCreated()
      const reply = chunk?.response || chunk
      const candidate = reply?.candidates?.[0]
      if (reply?.usageMetadata) usage = reply.usageMetadata
      for (const part of candidate?.content?.parts || []) {
        if (part?.thought === true) continue
        if (typeof part?.text === "string") {
          text += part.text
          events.push({ type: "response.output_text.delta", delta: part.text, output_index: 0 })
        }
        if (part?.functionCall) {
          const functionCall = part.functionCall
          const id = typeof functionCall.id === "string" && functionCall.id
            ? functionCall.id : "call_" + randomUUID().replaceAll("-", "")
          const item: Json = { id: "fc_" + randomUUID().replaceAll("-", ""),
            type: "function_call", call_id: id,
            name: functionCall.name, arguments: JSON.stringify(functionCall.args || {}), status: "completed" }
          if (typeof part.thoughtSignature === "string") item.thought_signature = part.thoughtSignature
          const duplicate = calls.find(call => call.call_id === id)
          if (duplicate) Object.assign(duplicate, item, { id: duplicate.id })
          else calls.push(item)
        }
      }
      if (candidate?.finishReason === "MAX_TOKENS")
        incompleteReason = "max_output_tokens"
      if (candidate?.finishReason && !["STOP", "MAX_TOKENS"].includes(candidate.finishReason))
        throw { source: "antigravity", operation: "stream_response", type: "protocol_error",
          message: "Antigravity terminated the response: " + candidate.finishReason,
          data: [{ finish_reason: candidate.finishReason }], causes: [] }
      return events
    },
    finish(finalUsage?: Json): ResponsesEvent[] {
      if (finished) return []
      finished = true
      const events = emitCreated()
      const output: Json[] = []
      if (text) {
        const item = { id: textId, type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text }] }
        output.push(item)
        events.push({ type: "response.output_item.done", output_index: count++, item })
      }
      for (const item of calls) {
        output.push(item)
        events.push({ type: "response.output_item.done", output_index: count++, item })
      }
      const stats = finalUsage || usage || {}
      const n = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0
      const prompt = n(stats.promptTokenCount)
      const thoughts = n(stats.thoughtsTokenCount)
      const total = n(stats.totalTokenCount)
      // Match 9Router's Gemini usage mapping: cached tokens are a subset of
      // prompt tokens, and reasoning tokens are included in completion.
      let candidates = n(stats.candidatesTokenCount)
      if (candidates === 0 && total > 0)
        candidates = Math.max(0, total - prompt - thoughts)
      const completion = candidates + thoughts
      const responseUsage: Json = {
        input_tokens: prompt, output_tokens: completion,
        total_tokens: typeof stats.totalTokenCount === "number" ? total : prompt + completion
      }
      if (typeof stats.cachedContentTokenCount === "number")
        responseUsage.input_tokens_details = { cached_tokens: stats.cachedContentTokenCount }
      if (typeof stats.thoughtsTokenCount === "number")
        responseUsage.output_tokens_details = { reasoning_tokens: thoughts }
      events.push({ type: incompleteReason ? "response.incomplete" : "response.completed",
        response: { id: responseId, status: incompleteReason ? "incomplete" : "completed",
          ...(incompleteReason ? { incomplete_details: { reason: incompleteReason } } : {}),
          output, usage: responseUsage,
          // Preserve all Google usageMetadata fields, including token modality
          // breakdowns unknown to the canonical Responses usage schema.
          ...(finalUsage || usage ? { usage_metadata: structuredClone(stats) } : {}) } })
      return events
    },
  }
}


export const DEFAULT_PORT = 20129
export const UPSTREAM = "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse"
const MAX_REQUEST = 64 * 1024 * 1024

function failure(operation: string, message: string, type = "protocol_error", data: Json[] = [], causes: Json[] = []) {
  return { source: "antigravity", operation, type, message, data, causes }
}
function secretEqual(received: string, expected: string) {
  const left = Buffer.from(received), right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}
function trusted(req: IncomingMessage) {
  const host = req.headers.host
  const remote = req.socket.remoteAddress
  return typeof host === "string" && /^(?:127\.0\.0\.1|localhost):\d+$/.test(host)
    && (remote === "127.0.0.1" || remote === "::ffff:127.0.0.1" || remote === "::1")
    && !req.headers.origin
}
function respond(res: ServerResponse, status: number, body: Json) {
  if (res.destroyed) return
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
  res.end(JSON.stringify(body))
}
async function readJson(req: IncomingMessage, limit = MAX_REQUEST) {
  let size = 0
  const parts: Buffer[] = []
  for await (const part of req) {
    size += part.length
    if (size > limit) throw failure("read_request", "Request exceeds maximum body size",
      "validation_error", [{ maximum: limit, received: size }])
    parts.push(Buffer.from(part))
  }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")) }
  catch { throw failure("read_request", "Malformed JSON body", "validation_error") }
}
async function emitSse(res: ServerResponse, event: Json, signal: AbortSignal) {
  if (signal.aborted || res.destroyed) throw failure("stream_response", "Client disconnected", "cancelled")
  if (!res.write("data: " + JSON.stringify(event) + "\n\n"))
    await once(res, "drain", { signal })
}

/** One upstream SSE frame => zero or more Responses events.
 * Do not retry, switch OAuth accounts, or replay partially streamed turns. */
async function bridgeStream(upstream: Response, res: ServerResponse, signal: AbortSignal) {
  if (!upstream.body) throw failure("upstream_stream", "Antigravity returned no SSE body")
  const translator = createResponseTranslator()
  const decoder = new TextDecoder()
  let buffer = "", terminal = false
  const processFrame = async (frame: string) => {
    const lines = frame.split(/\r?\n/)
    const kind = lines.find(line => line.startsWith("event:"))?.slice(6).trim()
    const data = lines.filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).trimStart()).join("\n")
    if (!data) return
    if (data === "[DONE]") { terminal = true; return }
    let packet: Json
    try { packet = JSON.parse(data) }
    catch (cause) {
      throw failure("parse_upstream_sse", "Antigravity returned malformed SSE JSON",
        "protocol_error", [{ event: kind ?? null, upstream_body: data,
          parse_error: cause instanceof Error ? cause.message : String(cause) }])
    }
    if (kind === "error" || packet.error) {
      const upstreamError = packet.error || packet
      throw failure("upstream_stream", String(upstreamError?.message || "Upstream SSE error"),
        "http_error", [{ code: upstreamError?.code ?? null, status: upstreamError?.status ?? null,
          event: kind ?? null, upstream_body: data, upstream_response: packet }])
    }
    for (const event of translator.onChunk(packet)) await emitSse(res, event, signal)
  }
  for await (const piece of upstream.body) {
    buffer += decoder.decode(piece, { stream: true })
    if (buffer.length > 8 * 1024 * 1024) throw failure("upstream_stream", "Antigravity SSE frame exceeds size limit")
    while (true) {
      const match = /\r?\n\r?\n/.exec(buffer)
      if (!match) break
      const frame = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      await processFrame(frame)
    }
  }
  buffer += decoder.decode()
  if (buffer.trim()) await processFrame(buffer)
  // Upstream may not emit [DONE] and instead end after a valid finishReason.
  // Translator does not invent output if no chunks were received.
  const finishedEvents = translator.finish()
  if (!finishedEvents.some(event => event.type === "response.output_item.done"))
    throw failure("upstream_stream", "Antigravity SSE ended without a model response")
  for (const event of finishedEvents) await emitSse(res, event, signal)
  return terminal
}

function vendorEndpoint(path: string, base = process.env.HH_VENDOR_URL) {
  let url: URL
  try { url = new URL(base ?? "http://127.0.0.1:20128") }
  catch { throw failure("vendor_configuration", "HH_VENDOR_URL must be an absolute URL", "validation_error") }
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))))
    throw failure("vendor_configuration", "Vendor requires HTTPS or loopback HTTP", "validation_error")
  return new URL(path, url).href
}

export function createGateway({ port = DEFAULT_PORT,
  apiKey = process.env.ANTIGRAVITY_GATEWAY_API_KEY,
  auth = createAuthManager({ dataDir: DATA_DIR }),
  accountOnly = false,
  vendorUrl = process.env.HH_VENDOR_URL,
  vendorControlGrant = process.env.HH_VENDOR_CONTROL_GRANT,
  fetchImpl = fetch, onError = (_error: Json) => {} } = {}) {
  if (typeof apiKey !== "string" || apiKey.length < 32)
    throw failure("create_gateway", "A local gateway key (32+ characters) is required", "validation_error")
  if (!accountOnly && (fetchImpl === fetch || port === DEFAULT_PORT || port === 20128))
    throw failure("create_gateway", "Legacy TypeScript inference is mock-fixture only", "validation_error")
  const inflight = new Set<AbortController>(), busy = new Set<string>()
  const quotaCache = new Map<string, { expiresAt: number; value: QuotaResult }>()
  const quotaInflight = new Map<string, Promise<QuotaResult>>()
  let server: ReturnType<typeof createServer> | null = null
  let serviceActive = false, verifierRegistered = false
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeLogin: (() => void) | undefined
  let published: { access_token: string; account_id: string; expires_at_ms: number; project_id: string | null } | null = null
  let authorizationError: Json | null = null
  let queue: Promise<unknown> = Promise.resolve()
  const status = () => ({ running: server !== null || serviceActive, ...auth.status(),
    ...(accountOnly ? { authorizationSynced: serviceActive && !authorizationError, authorizationError } : {}) })
  const catchError = (cause: any, operation: string) => {
    const error = cause?.source && Array.isArray(cause?.causes) && Array.isArray(cause?.data)
      ? cause : failure(operation, cause?.message || String(cause), "dependency_error")
    onError(error)
    return error
  }
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task)
    queue = result.then(() => undefined, () => undefined)
    return result
  }
  async function control(path: string, method: "PUT" | "DELETE", value?: Json) {
    if (typeof vendorControlGrant !== "string" || !vendorControlGrant.trim() || vendorControlGrant === apiKey)
      throw failure("vendor_control", "HH_VENDOR_CONTROL_GRANT must be separate from the Native key", "validation_error")
    const url = vendorEndpoint("/v1/antigravity/" + path, vendorUrl)
    let reply: Response
    try {
      reply = await fetchImpl(url, { method, redirect: "error",
        headers: { Authorization: "Bearer " + vendorControlGrant,
          ...(value ? { "Content-Type": "application/json" } : {}) },
        ...(value ? { body: JSON.stringify(value) } : {}), signal: AbortSignal.timeout(20000) })
    } catch (cause: any) {
      throw failure("vendor_control", "Vendor control request failed", "network_error", [{ code: cause?.cause?.code ?? cause?.code ?? null }])
    }
    if (!reply.ok) throw failure("vendor_control", "Vendor control request rejected", "http_error", [{ status_code: reply.status }])
    let receipt: Json
    try { receipt = await reply.json() }
    catch { throw failure("vendor_control", "Invalid Vendor control receipt") }
    if (receipt?.error !== null || receipt?.value?.accepted !== true)
      throw failure("vendor_control", "Vendor did not acknowledge control request")
  }
  async function registerVerifier(force = false) {
    if (!force && verifierRegistered) return
    verifierRegistered = false
    await control("native-auth", "PUT", { key_sha256: createHash("sha256").update(apiKey!, "utf8").digest("hex") })
    verifierRegistered = true
  }
  function clearRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = null
  }
  async function syncAuthorization(force = false) {
    clearRefresh()
    if (!serviceActive) return
    try {
      await registerVerifier()
      const selected = auth.status().selectedAccountId
      if (!selected) {
        if (force || published || authorizationError) await control("authorization", "DELETE")
        published = null; authorizationError = null
        return
      }
      const access = await auth.access(selected)
      const expires = access.expiresAt
      if (!Number.isSafeInteger(expires) || expires <= Date.now())
        throw failure("sync_authorization", "Selected Google authorization has invalid expiry", "validation_error")
      const value = { access_token: access.token, account_id: access.accountId,
        expires_at_ms: expires, project_id: access.projectId }
      if (force || authorizationError || JSON.stringify(value) !== JSON.stringify(published))
        await control("authorization", "PUT", value)
      published = value; authorizationError = null
      const remaining = expires - Date.now()
      const delay = remaining > REFRESH_LEAD_MS ? remaining - REFRESH_LEAD_MS : remaining
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        void serial(() => syncAuthorization()).catch(() => {})
      }, Math.max(1, Math.min(delay, 2147483647)))
      refreshTimer.unref()
    } catch (cause) {
      authorizationError = catchError(cause, "sync_authorization")
      throw authorizationError
    }
  }
  async function mutate<T>(task: () => Promise<T>, shouldRevoke: boolean | (() => boolean)) {
    return serial(async () => {
      if (!serviceActive) throw failure("account_mutation", "Start account service first", "state_error")
      const revoke = typeof shouldRevoke === "function" ? shouldRevoke() : shouldRevoke
      if (revoke) {
        try {
          await registerVerifier(true)
          await control("authorization", "DELETE")
          published = null
          authorizationError = null
        } catch (cause) {
          authorizationError = catchError(cause, "clear_selection")
          throw authorizationError
        }
      }
      let result: T
      try { result = await task() }
      catch (cause) {
        try { await syncAuthorization(revoke) } catch { /* reported by sync */ }
        throw cause
      }
      await syncAuthorization()
      return result
    })
  }
  async function getAccountUsage(id: string, force = false): Promise<QuotaResult> {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw failure("read_quota", "Invalid account identity", "validation_error")
    // The authorization owner verifies this exact account and refreshes its OAuth
    // token if needed. Reading quota must never change the selected account.
    if (!auth.status().accounts.some(account => account.id === id))
      throw failure("read_quota", "Account does not exist", "validation_error")
    const cached = quotaCache.get(id)
    if (!force && cached && cached.expiresAt > Date.now()) return cached.value
    const pending = quotaInflight.get(id)
    if (pending) return pending
    const read = async () => {
      const { token, projectId } = await auth.access(id)
      const value = await readAntigravityQuota({
        token, projectId, userAgent: ANTIGRAVITY_IDE_USER_AGENT, fetchImpl,
      })
      quotaCache.set(id, { expiresAt: Date.now() + 180_000, value })
      return value
    }
    const job = accountOnly ? serial(async () => {
      try { return await read() }
      finally { try { await syncAuthorization() } catch { /* quota outcome stays authoritative */ } }
    }) : read()
    quotaInflight.set(id, job)
    try { return await job }
    finally { quotaInflight.delete(id) }
  }
  async function forward(req: IncomingMessage, res: ServerResponse) {
    const abort = new AbortController()
    const onClose = () => { if (!res.writableEnded) abort.abort() }
    res.on("close", onClose)
    inflight.add(abort)
    let owner: string | null = null, streaming = false
    try {
      const payload = await readJson(req)
      if (!payload?.model || !Array.isArray(payload?.input))
        throw failure("forward", "Invalid Responses request", "validation_error")
      if (payload.stream === false)
        throw failure("forward", "Only streaming Responses are supported", "validation_error")
      const headerOwner = req.headers["x-hh-conversation-id"]
      if (headerOwner !== undefined &&
        (typeof headerOwner !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(headerOwner)))
        throw failure("forward", "Invalid conversation identity", "validation_error")
      if (headerOwner && payload.prompt_cache_key && headerOwner !== payload.prompt_cache_key)
        throw failure("forward", "Conversation header conflicts with prompt_cache_key", "validation_error")
      owner = String(headerOwner || payload.prompt_cache_key || randomUUID())
      if (busy.has(owner)) throw failure("forward", "Conversation already has an active request", "state_error")
      busy.add(owner)
      // Freeze the explicitly selected OAuth account for this request.
      const selected = auth.status().activeAccountId
      const { token, projectId } = await auth.access(selected ?? undefined)
      const request = toAntigravityRequest(payload, { projectId,
        model: payload.model, sessionId: owner })
      const upstream = await fetchImpl(UPSTREAM, {
        method: "POST", redirect: "error", signal: abort.signal,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json",
          Accept: "text/event-stream", "User-Agent": ANTIGRAVITY_IDE_USER_AGENT },
        body: JSON.stringify(request),
      })
      if (!upstream.ok) {
        // Preserve the actual Google error response. Previously this discarded
        // its body and reduced actionable INVALID_ARGUMENT details to "HTTP 400".
        const upstreamBody = await upstream.text()
        let upstreamResponse: unknown = null
        try { upstreamResponse = JSON.parse(upstreamBody) }
        catch { /* Non-JSON error bodies are still preserved verbatim below. */ }
        const upstreamError = upstreamResponse && typeof upstreamResponse === "object"
          && "error" in upstreamResponse
          ? (upstreamResponse as { error: unknown }).error : upstreamResponse
        const errorMessage = upstreamError && typeof upstreamError === "object"
          && "message" in upstreamError && typeof upstreamError.message === "string"
          ? upstreamError.message : upstreamBody.trim() || upstream.statusText
        const error = failure("upstream_request",
          "Antigravity upstream HTTP " + upstream.status + (errorMessage ? ": " + errorMessage : ""),
          "http_error", [{
            status_code: upstream.status, status_text: upstream.statusText,
            upstream_url: UPSTREAM, upstream_model: request.model,
            requested_model: payload.model, reasoning_effort: payload.reasoning?.effort ?? null,
            content_type: upstream.headers.get("content-type"),
            retry_after: upstream.headers.get("retry-after"),
            request_id: upstream.headers.get("x-request-id")
              ?? upstream.headers.get("x-goog-request-id") ?? null,
            upstream_body: upstreamBody, upstream_response: upstreamResponse
          }])
        onError(error); respond(res, upstream.status, { error }); return
      }
      if (!/text\/event-stream/i.test(upstream.headers.get("content-type") || ""))
        throw failure("upstream_request", "Antigravity did not return text/event-stream",
          "protocol_error", [{ content_type: upstream.headers.get("content-type") }])
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
      res.flushHeaders()
      streaming = true
      await bridgeStream(upstream, res, abort.signal)
      res.end()
    } catch (cause) {
      if (abort.signal.aborted || res.destroyed) return
      const error = catchError(cause, "forward")
      if (streaming) {
        res.end("event: error\ndata: " + JSON.stringify({ type: "response.failed",
          response: { status: "failed", error } }) + "\n\n")
      } else {
        const statusCode = error.type === "validation_error" ? 400
          : error.type === "state_error" ? 409 : 502
        respond(res, statusCode, { error })
      }
    } finally {
      if (owner) busy.delete(owner)
      inflight.delete(abort)
      res.off("close", onClose)
    }
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    if (!trusted(req) || !secretEqual(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""), apiKey!)) {
      respond(res, 403, { error: failure("authenticate", "Local gateway authorization failed", "auth_error") })
      return
    }
    const url = new URL(req.url || "/", "http://127.0.0.1")
    if (url.search) { respond(res, 404, { error: failure("route", "Unknown gateway route") }); return }
    try {
      if (url.pathname === "/v1/responses" && req.method === "POST") {
        await forward(req, res); return
      }
      if (url.pathname === "/health" && req.method === "GET") {
        respond(res, 200, { value: status(), error: null }); return
      }
      if (url.pathname === "/v1/accounts" && req.method === "GET") {
        respond(res, 200, { value: status(), error: null }); return
      }
      if (url.pathname === "/v1/accounts/usage" && req.method === "POST") {
        const body = await readJson(req, 4096)
        const value = await getAccountUsage(body?.id, body?.force === true)
        respond(res, 200, { value, error: null }); return
      }
      if (req.method === "POST") {
        let value: Json
        switch (url.pathname) {
          case "/v1/accounts/login": value = await auth.beginLogin(); break
          case "/v1/accounts/select": {
            const body = await readJson(req, 4096)
            value = await auth.select(body.id); break
          }
          case "/v1/accounts/disconnect": value = await auth.disconnect(); break
          case "/v1/accounts/remove": {
            const body = await readJson(req, 4096)
            value = await auth.remove(body.id)
            quotaCache.delete(body.id)
            break
          }
          default: respond(res, 404, { error: failure("route", "Unknown gateway route") }); return
        }
        respond(res, 200, { value, error: null }); return
      }
      respond(res, 404, { error: failure("route", "Unknown gateway route") })
    } catch (cause) {
      respond(res, 409, { value: null, error: catchError(cause, "account_command") })
    }
  }
  return {
    status,
    getAccountUsage,
    async start() {
      if (server || serviceActive) throw failure("start", "Antigravity account service already running", "state_error")
      await auth.load()
      if (accountOnly) {
        serviceActive = true
        verifierRegistered = false
        unsubscribeLogin = auth.onLoginSaved(id => {
          quotaCache.delete(id)
          if (auth.status().selectedAccountId === id)
            void serial(() => syncAuthorization(true)).catch(() => {})
        })
        try { await serial(() => syncAuthorization(true)) } catch { /* error recorded; explicit selection can recover */ }
        return { running: true, port: 20128 }
      }
      const next = createServer((req, res) => { void route(req, res) })
      try {
        await new Promise<void>((resolve, reject) => {
          next.once("error", reject)
          next.listen(port, "127.0.0.1", resolve)
        })
      } catch (cause) {
        next.close()
        throw catchError(cause, "listen")
      }
      server = next
      return { running: true, port }
    },
    async beginLogin() { return await auth.beginLogin() },
    async selectAccount(id: string) {
      if (accountOnly && !auth.status().accounts.some(item => item.id === id))
        throw failure("select_account", "Unknown Antigravity account", "validation_error")
      return accountOnly ? mutate(() => auth.select(id), true) : auth.select(id)
    },
    async disconnectAccount() { return accountOnly ? mutate(() => auth.disconnect(), true) : auth.disconnect() },
    async removeAccount(id: string) {
      const value = accountOnly ? await mutate(() => auth.remove(id), () => auth.status().selectedAccountId === id) : await auth.remove(id)
      quotaCache.delete(id)
      return value
    },
    async stop() {
      if (accountOnly) {
        if (!serviceActive) return { stopped: false }
        await serial(async () => {
          serviceActive = false; clearRefresh(); unsubscribeLogin?.(); unsubscribeLogin = undefined
          published = null; verifierRegistered = false; quotaCache.clear()
          await auth.close()
        })
        return { stopped: true }
      }
      if (!server) return { stopped: false }
      for (const task of inflight) task.abort()
      quotaCache.clear()
      const previous = server; server = null
      await auth.close()
      previous.closeAllConnections()
      await new Promise<void>(done => previous.close(() => done()))
      return { stopped: true }
    },
  }
}

export function createAccountService(options: Parameters<typeof createGateway>[0] = {}) {
  return createGateway({ ...options, accountOnly: true })
}

type Gateway = ReturnType<typeof createGateway>

function hhError(cause: any, operation: string): Json {
  if (cause?.source && typeof cause?.operation === "string" &&
    Array.isArray(cause.data) && Array.isArray(cause.causes)) return cause
  return { source: "antigravity", operation, type: "dependency_error",
    message: cause?.message || "Antigravity operation failed",
    data: [{ code: cause?.code ?? null, status: cause?.status ?? null }], causes: [] }
}

export function createAntigravityApplication({
  gatewayFactory = createAccountService,
  authFactory = createAuthManager,
  ensureCredential = ensureLocalCredential,
  readKey = readLocalKey,
  fetchImpl = fetch,
} = {}) {
  const errors: Json[] = []
  const accountOnly = gatewayFactory === createAccountService
  let gateway: Gateway | null = null
  let auth: ReturnType<typeof createAuthManager> | null = null
  let loadingManager: Promise<ReturnType<typeof createAuthManager>> | null = null
  let starting: Promise<Json> | null = null
  const record = (error: Json) => { errors.push(error); if (errors.length > 64) errors.shift() }
  async function manager() {
    if (auth) return auth
    if (!loadingManager) loadingManager = (async () => {
      const candidate = authFactory({ dataDir: DATA_DIR, fetchImpl })
      // Retain the owner only after a valid, fully loaded credential vault.
      // A corrupt or undecryptable vault must keep failing closed.
      await candidate.load()
      auth = candidate
      return candidate
    })().finally(() => { loadingManager = null })
    return loadingManager
  }
  async function readStatus(): Promise<Json> {
    if (gateway) return { ...gateway.status(), verified: true, externallyManaged: false }
    return { ...(await manager()).status(), running: false, verified: false, externallyManaged: false }
  }
  async function boot(): Promise<Json> {
    if (gateway) return { ...gateway.status(), running: true, verified: true, started: false }
    if (starting) return starting
    starting = (async () => {
      await ensureCredential()
      const key = readKey()
      if (!key) throw Error("Antigravity Native credential is unavailable")
      const next = gatewayFactory({ apiKey: key, auth: await manager(), onError: record, fetchImpl })
      await next.start()
      gateway = next
      return { ...gateway.status(), verified: true, started: true, externallyManaged: false }
    })().finally(() => { starting = null })
    return starting
  }
  async function action(method: "start" | "login" | "select" | "clear-selection" | "disconnect" | "remove", id?: string): Promise<Json> {
    if (method === "start") return boot()
    const state = await boot()
    if (!state.verified) throw Error("Antigravity gateway is unavailable")
    if (gateway) {
      switch (method) {
        case "login": return gateway.beginLogin()
        case "select": return gateway.selectAccount(id!)
        case "clear-selection":
        case "disconnect": return gateway.disconnectAccount()
        case "remove": return gateway.removeAccount(id!)
      }
    }
    throw Error("Antigravity account service unavailable")
  }
  async function quota(id: string, force = false) {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw { source: "antigravity", operation: "read_quota", type: "validation_error",
        message: "Invalid account ID", data: [], causes: [] }
    await boot()
    if (!gateway) throw Error("Antigravity account service unavailable")
    return gateway.getAccountUsage(id, force)
  }
  async function stop() {
    if (starting) await starting.catch(() => undefined)
    if (loadingManager) await loadingManager.catch(() => undefined)
    if (gateway) await gateway.stop()
    else if (auth) await auth.close()
    gateway = null; auth = null
  }
  return {
    async shutdown() { await closeAllPanels(); await stop(); },
    async request(operation: string, input: Json = {}) {
      const request = { input };
      if (operation === "get_error") return errors.splice(0);
      try {
        switch (operation) {
          case "extension_models":
            if (accountOnly) {
              try { if (readKey()) await boot() }
              catch (cause) { record(hhError(cause, "activate_account_service")) }
            }
            return { value: extensionModels(accountOnly ? vendorEndpoint("/v1/antigravity/responses") : DEFAULT_PORT), error: null }
          case "describe": return { pluginId: "antigravity", entry: "panel.html" }
          case "open": return await openPanel(request.input!.instanceId, request.input!.rendererOrigin, {
            status: readStatus,
            action,
            quota,
            onError: record,
          })
          case "close": return await closePanel(request.input!.instanceId)
          case "setup_status": {
            const status = await readStatus()
            return { ...status, hasKey: hasLocalKey(), authenticated: !!status.hasCredentials,
              authKnown: true, ownedByPanel: gateway !== null }
          }
          case "setup_start": return boot()
          case "setup_login": {
            const result = await action("login")
            return { authorize_url: result.authorize_url }
          }
          case "uninstall": {
            await closeAllPanels()
            await stop()
            return { uninstalled: true, message: "Đã gỡ extension Antigravity" }
          }
          case "start": return { value: await boot(), error: null }
          case "begin_login": return { value: await action("login"), error: null }
          case "status": return { value: await readStatus(), error: null }
          case "stop":
            await stop()
            return { value: { stopped: true, externallyManaged: false }, error: null }
          default: throw Error("Unknown Antigravity plugin API")
        }
      } catch (cause) {
        const error = hhError(cause, operation)
        record(error)
        if (operation !== "start" && operation !== "begin_login" && operation !== "status" && operation !== "stop") throw new Error(error.message, { cause: error })
        return { value: null, error }
      }
    },
  }
}

export const application = createAntigravityApplication()

// Standalone app entry: concrete local lifecycle functions, not RPC.
export function openApplicationPanel(input: Json) { return application.request("open", input); }
export function closeApplicationPanel(instanceId: string) { return application.request("close", {instanceId}); }
export function applicationModels() { return application.request("extension_models", {}); }
export function stopApplication() { return application.shutdown(); }
