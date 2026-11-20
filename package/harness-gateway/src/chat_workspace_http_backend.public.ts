import type { BackendPort, ClientDraftInput, ClientSendInput, ControlResult,
  ConfirmDraftResult, EditResult, QueueDraftResult, RemoveDraftResult, SendResult } from "./contracts.js"

/**
 * Slice 2E — one real HTTP BackendPort invocation per business command.
 *
 * The server config owner supplies an authenticated Chat Workspace *loopback*
 * URL such as http://127.0.0.1:54321/<48-hex-bearer>/api. The random path
 * segment is the actual server's access bearer; never derive it from client
 * input or expose it in errors. A Result/error is distinct from HTTP status.
 *
 * The outer requestId/userId remain on the Gateway side. Native Send retains
 * input.id for the Backend's RAM idempotency lease, but no retry occurs here.
 */
export type ChatWorkspaceHttpBackendOptions = Readonly<{
  /** Trusted server-owned URL, e.g. new URL("api", chatWorkspaceServer.url).href. */
  apiUrl: string
  /** Server-generated child owner capability, never supplied by a client. */
  ownerToken?: string
  /** Full request + response timeout in milliseconds; default 10 seconds. */
  timeoutMs?: number
  /** Injectable for contract tests; must implement standard fetch semantics. */
  fetchImpl?: typeof fetch
  /** Server owner may abort this adapter's in-flight requests on shutdown. */
  signal?: AbortSignal
}>

export type HttpBackendError = Readonly<{
  source: string
  operation: string
  type: string
  message: string
  data: readonly unknown[]
  causes: readonly HttpBackendError[]
}>

/**
 * Provenance is deliberately in memory and tied to the exact HHError object
 * thrown by a completed Chat Workspace `{value:null,error}` HTTP response.
 * An independently constructed HHError (or a fetch failure resembling one)
 * must not be treated as a completed backend Result.
 */
const observedBackendResultErrors = new WeakMap<object, BackendMethod>()

export type ChatWorkspaceHttpFailure =
  | Readonly<{ kind: "definitive_rejection"; error: HttpBackendError }>
  | Readonly<{ kind: "backend_result_error"; error: HttpBackendError }>
  | Readonly<{ kind: "unknown_outcome"; error: ChatWorkspaceHttpFault }>
  | Readonly<{ kind: "other"; error: unknown }>

/**
 * Classifies an error WITHOUT mutating, wrapping or discarding the original
 * six-field HHError. Safe only in the same process at the immediate catch site.
 *
 * Only known pre-apply edit_draft validation/state guards prove rejection:
 * - chat_workspace edit_draft state_error/validation_error (intervention queue);
 * - desktop edit_draft protocol_error (host precondition before queue.edit).
 *
 * All other Result.error cases are authoritative *server failure responses*,
 * but do not prove the side effect was not applied (e.g. post-apply exceptions).
 * Network disconnect/timeout or malformed responses remain unknown.
 *
 * Gateway integration: the trusted composition passes this function as
 * openGatewayTransport({ classifyBackendFailure }). Only definitive_rejection
 * is durably settled as rejected with the full original HHError. Default
 * omitted-classifier behavior remains processing/unresolved on any throw.
 * The classifier does not emit Backend→Gateway SSE or client UI events.
 * Delivery of rejection receipts to the external UI is still unwired.
 */
export function classifyChatWorkspaceHttpFailure(cause: unknown): ChatWorkspaceHttpFailure {
  if (typeof cause === "object" && cause !== null && isBackendError(cause)) {
    const method = observedBackendResultErrors.get(cause)
    if (method !== undefined) {
      const preApplyEditRejection = method === "edit_draft"
        && cause.operation === "edit_draft"
        && (cause.source === "chat_workspace"
          && (cause.type === "state_error" || cause.type === "validation_error")
          || cause.source === "desktop" && cause.type === "protocol_error")
      return preApplyEditRejection
        ? { kind: "definitive_rejection", error: cause }
        : { kind: "backend_result_error", error: cause }
    }
  }
  if (cause instanceof ChatWorkspaceHttpFault && cause.type === "unknown_outcome")
    return { kind: "unknown_outcome", error: cause }
  return { kind: "other", error: cause }
}

export class ChatWorkspaceHttpFault extends Error implements HttpBackendError {
  readonly source = "chat_workspace_http_backend"
  readonly data: readonly unknown[]
  readonly causes: readonly HttpBackendError[]
  constructor(readonly operation: string, readonly type: string, message: string,
    data: readonly unknown[] = [], causes: readonly HttpBackendError[] = []) {
    super(message)
    this.name = "ChatWorkspaceHttpFault"
    this.data = data
    this.causes = causes
  }
}

function fault(operation: string, type: string, message: string,
  data: readonly unknown[] = [], causes: readonly HttpBackendError[] = []): never {
  throw new ChatWorkspaceHttpFault(operation, type, message, data, causes)
}

function nonempty(operation: string, name: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256
    || value.includes("\0")) {
    return fault(operation, "invalid_argument", name + " must be a nonempty bounded string")
  }
  return value
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function isBackendError(value: unknown): value is HttpBackendError {
  const item = record(value)
  return !!item && typeof item.source === "string"
    && typeof item.operation === "string" && typeof item.type === "string"
    && typeof item.message === "string" && Array.isArray(item.data)
    && Array.isArray(item.causes)
}

function originatingError(cause: unknown): HttpBackendError {
  if (isBackendError(cause)) return cause
  const error = cause instanceof Error ? cause : null
  const properties = record(cause)
  const inner = properties && record(properties.cause)
  const system = inner ?? properties
  const details: Record<string, unknown> = { name: error?.name ?? typeof cause }
  for (const key of ["code", "errno", "syscall", "address", "port"] as const) {
    const value = system?.[key]
    if (typeof value === "number" || typeof value === "string")
      details[key] = value
  }
  return {
    source: "node_fetch", operation: "fetch", type: "transport_error",
    // A raw fetch error may include the bearer URL. Keep the system error
    // category/code instead of copying a potentially secret error message.
    message: error?.name ?? "Non-Error transport failure",
    data: [details], causes: [],
  }
}

function assertConfig(options: ChatWorkspaceHttpBackendOptions) {
  if (!options || typeof options.apiUrl !== "string")
    return fault("configure", "invalid_argument", "Trusted backend apiUrl is required")
  let url: URL
  try { url = new URL(options.apiUrl) }
  catch { return fault("configure", "invalid_argument", "Backend apiUrl is invalid") }
  // The current Chat Workspace HTTP listener checks its loopback Host header
  // and a randomized 24-byte bearer in the path. Block LAN/Internet and URLs
  // with embedded credentials, unexpected path, query or fragments.
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port
    || !/^\/[0-9a-f]{48}\/api$/.test(url.pathname)
    || url.search || url.hash || url.username || url.password)
    return fault("configure", "invalid_argument",
      "Backend must use its trusted 127.0.0.1:<port>/<48-hex-bearer>/api endpoint")
  if (options.ownerToken !== undefined && !/^[a-f0-9]{64}$/.test(options.ownerToken))
    return fault("configure", "invalid_argument",
      "Managed Backend owner capability is malformed")
  const timeoutMs = options.timeoutMs ?? 10_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000)
    return fault("configure", "invalid_argument", "timeoutMs must be 1..120000")
  const fetchImpl = options.fetchImpl ?? fetch
  if (typeof fetchImpl !== "function")
    return fault("configure", "invalid_argument", "fetchImpl must be a function")
  if (options.signal !== undefined
    && (typeof options.signal !== "object"
      || typeof options.signal.addEventListener !== "function"
      || typeof options.signal.removeEventListener !== "function"))
    return fault("configure", "invalid_argument", "signal must be an AbortSignal")
  return { url: url.href, timeoutMs, fetchImpl, signal: options.signal,
    ownerToken: options.ownerToken }
}

type BackendMethod = "edit_draft" | "queue_draft" | "remove_draft"
  | "confirm_draft" | "pause" | "cancel" | "send"
type DesktopRequest =
  | { method: "edit_draft"; conversationId: string; draftId: string; text: string }
  | { method: "queue_draft"; input: ClientDraftInput }
  | { method: "remove_draft"; conversationId: string; draftId: string }
  | { method: "confirm_draft"; conversationId: string; draftId: string; requestId: string }
  | { method: "pause"; conversationId: string; sendId: string }
  | { method: "cancel"; conversationId: string }
  | { method: "send"; input: ClientSendInput }

function draftText(value: unknown, label: string, limit: number, trim: boolean): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")
    || trim && !value.trim() || Buffer.byteLength(value, "utf8") > limit)
    return fault("draft", "invalid_argument", label + " is empty or exceeds UTF-8 limit")
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return fault("draft", "invalid_argument", label + " has an unpaired surrogate")
    } else if (unit >= 0xdc00 && unit <= 0xdfff)
      return fault("draft", "invalid_argument", label + " has an unpaired surrogate")
  }
  return value
}

function validatedDraftInput(value: unknown, conversationId: string): ClientDraftInput {
  const input = record(value)
  if (!input || Object.getPrototypeOf(input) !== Object.prototype
    || Object.keys(input).length !== 3
    || !["id", "conversationId", "text"].every(key => Object.hasOwn(input, key))
    || input.conversationId !== conversationId)
    return fault("queue_draft", "invalid_argument", "Draft input must match exact native fields and owner")
  return { id: draftText(input.id, "id", 256, false),
    conversationId, text: draftText(input.text, "text", 65536, true) }
}

function validatedSendInput(value: unknown, conversationId: string): ClientSendInput {
  const input = record(value)
  if (!input || Object.getPrototypeOf(input) !== Object.prototype
    || Object.keys(input).length !== 5
    || !["type", "id", "conversationId", "text", "items"].every(key => Object.hasOwn(input, key))
    || input.type !== "send" || input.conversationId !== conversationId
    || typeof input.id !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.id))
    return fault("send", "invalid_argument", "Send identity or input fields are invalid")
  const items = record(input.items)
  if (!items || Object.getPrototypeOf(items) !== Object.prototype
    || Object.keys(items).length !== 2
    || !Object.hasOwn(items, "model_id") || !Object.hasOwn(items, "access"))
    return fault("send", "invalid_argument", "Send selections require model_id/access only")
  for (const field of ["model_id", "access"]) {
    const selected = items[field]
    if (typeof selected !== "string" || !selected || selected.length > 256
      || selected.trim() !== selected || [...selected].some(character =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))
      return fault("send", "invalid_argument", "Invalid Send model/access selection")
  }
  const text = input.text
  if (typeof text !== "string" || !text.trim() || text.includes("\0")
    || Buffer.byteLength(text, "utf8") > 32 * 1024)
    return fault("send", "invalid_argument", "Send text must be 1..32768 UTF-8 bytes")
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return fault("send", "invalid_argument", "Send text has an unpaired surrogate")
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return fault("send", "invalid_argument", "Send text has an unpaired surrogate")
    }
  }
  const sanitized: ClientSendInput = {
    type: "send", id: input.id, conversationId,
    text, items: { model_id: items.model_id as string, access: items.access as string },
  }
  if (Buffer.byteLength(JSON.stringify({ method: "send", conversationId, input: sanitized }), "utf8")
    > 48 * 1024)
    return fault("send", "invalid_argument", "Send JSON exceeds 49152 bytes")
  return sanitized
}

/**
 * Factory returns the existing Gateway's BackendPort type. Request correlation
 * IDs are deliberately local: current DesktopRequest has no requestId field.
 */
export function createChatWorkspaceHttpBackendPort(
  options: ChatWorkspaceHttpBackendOptions,
): BackendPort {
  const config = assertConfig(options)

  async function request(method: BackendMethod, requestId: string,
    desktopRequest: DesktopRequest): Promise<unknown> {
    nonempty(method, "requestId", requestId)
    nonempty(method, "conversationId", desktopRequest.method === "send"
      || desktopRequest.method === "queue_draft"
      ? desktopRequest.input.conversationId : desktopRequest.conversationId)
    if (config.signal?.aborted)
      return fault(method, "cancelled_before_dispatch",
        "Backend operation was aborted before network dispatch", [{ method, requestId }])

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let externalAbort: (() => void) | undefined
    let rejectDeadline: ((reason: HttpBackendError) => void) | undefined
    // Promise.race also bounds injected fetch implementations that ignore an
    // AbortSignal. In all timeout/abort cases business outcome is unknown.
    const deadline = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject
    })
    function terminate(reason: "timeout" | "aborted"): void {
      rejectDeadline?.(new ChatWorkspaceHttpFault(method, "unknown_outcome",
        "Backend " + reason + " after dispatch; operation outcome is unknown",
        [{ method, requestId, reason }]))
      controller.abort()
    }
    timer = setTimeout(() => terminate("timeout"), config.timeoutMs)
    if (config.signal) {
      externalAbort = () => terminate("aborted")
      config.signal.addEventListener("abort", externalAbort, { once: true })
      if (config.signal.aborted) {
        clearTimeout(timer)
        config.signal.removeEventListener("abort", externalAbort)
        return fault(method, "cancelled_before_dispatch",
          "Backend operation was aborted before network dispatch", [{ method, requestId }])
      }
    }
    try {
      const response = await Promise.race([
        (async () => {
          const result = await config.fetchImpl(config.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json",
              ...(config.ownerToken === undefined
                ? {} : { "X-HH-Gateway-Owner": config.ownerToken }) },
            body: JSON.stringify({ request: desktopRequest }),
            redirect: "error",
            cache: "no-store",
            credentials: "omit",
            signal: controller.signal,
          })
          // Entire body is still under deadline and controller ownership.
          const payload = await result.text()
          return { status: result.status, ok: result.ok, payload }
        })(), deadline,
      ])

      // An HTTP rejection does not prove what happened to the Native request:
      // proxies can respond after dispatch, and an invalid owner capability
      // must never be interpreted as an authoritative Backend Result.error.
      // Do not retry or fall back to an unguarded request.
      if (response.status < 200 || response.status >= 300)
        return fault(method, "unknown_outcome",
          "Backend HTTP request did not prove the operation outcome",
          [{ method, requestId, status_code: response.status }])

      let parsed: unknown
      try { parsed = JSON.parse(response.payload) }
      catch (cause) {
        return fault(method, "unknown_outcome",
          "Backend returned invalid JSON", [{ method, requestId, status_code: response.status }],
          [originatingError(cause)])
      }
      const result = record(parsed)
      if (result && isBackendError(result.error) && result.value === null) {
        observedBackendResultErrors.set(result.error, method)
        throw result.error // Preserve the real backend's complete six-field HHError.
      }
      if (!result || !Object.hasOwn(result, "value") || result.error !== null
        || result.value === null)
        return fault(method, "unknown_outcome",
          "Backend returned an invalid or ambiguous Result envelope",
          [{ method, requestId }])
      return result.value
    } catch (cause) {
      if (isBackendError(cause)) throw cause
      return fault(method, "unknown_outcome",
        "Backend transport failed after dispatch; operation outcome is unknown",
        [{ method, requestId }], [originatingError(cause)])
    } finally {
      clearTimeout(timer)
      if (externalAbort) config.signal?.removeEventListener("abort", externalAbort)
    }
  }

  function requireIdentity(input: { userId: string; requestId: string; conversationId: string }) {
    nonempty("request", "userId", input?.userId)
    nonempty("request", "requestId", input?.requestId)
    nonempty("request", "conversationId", input?.conversationId)
  }

  function normalizeControl(value: unknown, method: "pause" | "cancel",
    requestId: string, expectedSendId?: string): ControlResult {
    const result = record(value)
    if (result && result.accepted === false && typeof result.reason === "string")
      return { accepted: false, reason: result.reason }
    if (!result || result.accepted !== true || typeof result.sendId !== "string"
      || !result.sendId || (expectedSendId && result.sendId !== expectedSendId))
      return fault(method, "unknown_outcome",
        "Backend control response does not prove this request was accepted",
        [{ method, requestId, reason: "identity_mismatch" }])
    return { accepted: true, sendId: result.sendId }
  }

  return {
    async queueDraft(input): Promise<QueueDraftResult> {
      requireIdentity(input)
      const checked = validatedDraftInput(input.input, input.conversationId)
      const value = await request("queue_draft", input.requestId,
        { method: "queue_draft", input: checked })
      const receipt = record(value)
      if (!receipt || Object.keys(receipt).length !== 5
        || receipt.type !== "intervention" || receipt.status !== "queued"
        || receipt.id !== checked.id || receipt.conversationId !== checked.conversationId
        || receipt.text !== checked.text)
        return fault("queue_draft", "unknown_outcome",
          "Native Draft queue reply did not prove exact identity and text",
          [{ requestId: input.requestId, reason: "draft_receipt_mismatch" }])
      return { type: "intervention", status: "queued", id: checked.id,
        conversationId: checked.conversationId, text: checked.text }
    },
    async removeDraft(input): Promise<RemoveDraftResult> {
      requireIdentity(input)
      const draftId = draftText(input.draftId, "draftId", 256, false)
      const value = await request("remove_draft", input.requestId, {
        method: "remove_draft", conversationId: input.conversationId, draftId,
      })
      const receipt = record(value)
      if (!receipt || Object.keys(receipt).length !== 1 || receipt.removed !== true)
        return fault("remove_draft", "unknown_outcome",
          "Native Draft remove reply did not prove exact removal",
          [{ requestId: input.requestId, reason: "draft_receipt_mismatch" }])
      return { removed: true }
    },
    async confirmDraft(input): Promise<ConfirmDraftResult> {
      requireIdentity(input)
      const draftId = draftText(input.draftId, "draftId", 256, false)
      const value = await request("confirm_draft", input.requestId, {
        method: "confirm_draft", conversationId: input.conversationId,
        draftId, requestId: input.requestId,
      })
      const receipt = record(value)
      if (!receipt || Object.keys(receipt).length !== 3
        || receipt.accepted !== true || receipt.draftId !== draftId
        || receipt.confirmRequestId !== input.requestId)
        return fault("confirm_draft", "unknown_outcome",
          "Native confirmation ACK does not correlate exact Draft/outer request ID",
          [{ requestId: input.requestId, reason: "confirm_receipt_mismatch" }])
      // This is not Native Request inclusion. Only the source event with
      // exact inclusion.confirmRequestId can prove that later transition.
      return { accepted: true, draftId, confirmRequestId: input.requestId }
    },
    async send(input): Promise<SendResult> {
      requireIdentity(input)
      const checked = validatedSendInput(input.input, input.conversationId)
      const value = await request("send", input.requestId, { method: "send", input: checked })
      const receipt = record(value)
      if (!receipt || typeof receipt.accepted !== "boolean" || receipt.sendId !== checked.id)
        return fault("send", "unknown_outcome",
          "Backend Send reply did not confirm the exact native Send identity",
          [{ requestId: input.requestId, reason: "send_receipt_mismatch" }])
      const reason = typeof receipt.reason === "string" && receipt.reason.length <= 512
        ? receipt.reason : undefined
      return receipt.accepted ? { accepted: true, sendId: checked.id }
        : { accepted: false, sendId: checked.id,
          ...(reason !== undefined ? { reason } : {}) }
    },
    async editDraft(input): Promise<EditResult> {
      requireIdentity(input)
      nonempty("edit_draft", "draftId", input.draftId)
      if (typeof input.text !== "string")
        return fault("edit_draft", "invalid_argument", "text must be a string")
      const value = await request("edit_draft", input.requestId, {
        method: "edit_draft", conversationId: input.conversationId,
        draftId: input.draftId, text: input.text,
      })
      const draft = record(value)
      if (!draft || draft.type !== "intervention"
        || draft.id !== input.draftId || draft.conversationId !== input.conversationId
        || draft.text !== input.text || draft.status !== "queued")
        return fault("edit_draft", "unknown_outcome",
          "Backend edit result did not confirm the exact draft identity and text",
          [{ requestId: input.requestId, reason: "draft_receipt_mismatch" }])
      return { status: "applied", text: input.text }
    },
    async pause(input): Promise<ControlResult> {
      requireIdentity(input)
      nonempty("pause", "sendId", input.sendId)
      return normalizeControl(await request("pause", input.requestId, {
        method: "pause", conversationId: input.conversationId, sendId: input.sendId,
      }), "pause", input.requestId, input.sendId)
    },
    async cancel(input): Promise<ControlResult> {
      requireIdentity(input)
      return normalizeControl(await request("cancel", input.requestId, {
        method: "cancel", conversationId: input.conversationId,
      }), "cancel", input.requestId)
    },
  }
}
