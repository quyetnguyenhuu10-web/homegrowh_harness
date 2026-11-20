/** Canonical Backend presentation pager transport. The Server owns the View ID
 * and authorization; this adapter NEVER creates a new paging algorithm, API
 * owner or client-authenticated Backend URL. No implicit retry of any command.
 */
export type NativePageRequest = Readonly<{
  type: "page"; requestId: number; direction: "older" | "newer"
}>
export type NativePageReceipt = Readonly<{
  requestId: number; hasMore: boolean; hasOlder: boolean; hasNewer: boolean
}>
export type NativePageChange = Readonly<{
  type: "batch"; direction: "older" | "newer";
  mutations: readonly Readonly<Record<string, unknown>>[];
  response: NativePageReceipt
}>
export type NativeViewIdentity = Readonly<{ conversationId: string; viewId: string }>
export type NativeViewSelection = Readonly<{ model_id: string; reasoning_effort?: string }>
export type NativeBackendError = Readonly<{ source: string; operation: string;
  type: string; message: string; data: readonly unknown[];
  causes: readonly NativeBackendError[] }>
/** The Backend owns every canonical row and optional warning. The adapter
 * verifies envelope identities and retains the original payload unchanged. */
export type NativeViewResync = Readonly<NativeViewIdentity & {
  atTail: boolean
  rows: readonly Readonly<Record<string, unknown>>[]
  activities: readonly Readonly<{ conversationId: string; sendId: string;
    status: "running" | "completed" | "failed" }>[]
  status: string
  conversations: readonly Readonly<{ id: string; repositoryPath: string; title: string }>[]
  usage?: Readonly<{ used: number; limit: number }>
  persistenceIssue?: Readonly<{ pending: number; failure: NativeBackendError }> | null
  errorNotices?: readonly Readonly<{ id: string; error: NativeBackendError }>[]
}>
export type NativeViewOptions = Readonly<{
  apiUrl: string
  /** Required: no presentation mutation against legacy unguarded Backend. */
  ownerToken: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}>
export type NativeViewFaultKind = "invalid_argument" | "unknown_outcome"
  | "backend_error" | "closed"
export class NativeViewFault extends Error {
  readonly source = "chat_workspace_view"
  readonly data: readonly unknown[] = []
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: NativeViewFaultKind,
    message: string) { super(message); this.name = "NativeViewFault" }
}
const ownedFaults = new WeakSet<NativeViewFault>()
function ownedFault(operation: string, type: NativeViewFaultKind, message: string): NativeViewFault {
  const cause = new NativeViewFault(operation, type, message)
  ownedFaults.add(cause)
  return cause
}
function failure(operation: string, type: NativeViewFaultKind, message: string): never {
  throw ownedFault(operation, type, message)
}
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    ? value as Record<string, unknown> : null
}
function exactly(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field))
}
function wellFormed(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const u = input.charCodeAt(i)
    if (u >= 0xd800 && u <= 0xdbff) {
      const next = input.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (u >= 0xdc00 && u <= 0xdfff) return false
  }
  return true
}
function id(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 256
    || !wellFormed(value) || [...value].some(c => {
      const u = c.codePointAt(0)!
      return u < 32 || u === 127 || u >= 128 && u <= 159
    }))
    return failure("validate", "invalid_argument", "Invalid native " + name)
  return value
}
function owner(value: unknown): NativeViewIdentity {
  const input = object(value)
  if (!input || !exactly(input, ["conversationId", "viewId"]))
    return failure("validate", "invalid_argument", "View owner has extra or missing fields")
  return { conversationId: id(input.conversationId, "conversationId"),
    viewId: id(input.viewId, "viewId") }
}
function pageInput(value: unknown): NativePageRequest {
  const input = object(value)
  if (!input || !exactly(input, ["type", "requestId", "direction"])
    || input.type !== "page" || typeof input.requestId !== "number"
    || !Number.isSafeInteger(input.requestId) || input.requestId <= 0
    || (input.direction !== "older" && input.direction !== "newer"))
    return failure("page", "invalid_argument", "Expected canonical native ChatPageRequest")
  return { type: "page", requestId: input.requestId, direction: input.direction }
}
function config(options: NativeViewOptions) {
  if (!options || typeof options.apiUrl !== "string")
    return failure("configure", "invalid_argument", "Trusted Backend URL required")
  let url: URL
  try { url = new URL(options.apiUrl) }
  catch { return failure("configure", "invalid_argument", "Invalid Backend URL") }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port
    || !/^\/[0-9a-f]{48}\/api$/.test(url.pathname)
    || url.username || url.password || url.search || url.hash
    || !/^[0-9a-f]{64}$/.test(options.ownerToken))
    return failure("configure", "invalid_argument",
      "Native View Backend must be server-managed 127.0.0.1 with owner capability")
  const timeoutMs = options.timeoutMs ?? 10_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000
    || options.fetchImpl !== undefined && typeof options.fetchImpl !== "function"
    || options.signal !== undefined && (typeof options.signal !== "object"
      || typeof options.signal.addEventListener !== "function"
      || typeof options.signal.removeEventListener !== "function"
      || typeof options.signal.aborted !== "boolean"))
    return failure("configure", "invalid_argument", "Invalid timeout, signal or fetch port")
  return { apiUrl: url.href, token: options.ownerToken, timeoutMs,
    fetchImpl: options.fetchImpl ?? fetch, signal: options.signal }
}
type NativeRequest = (NativeViewIdentity &
  ({ method: "open"; secondary: true } | { method: "resync" }
    | { method: "page"; page: NativePageRequest } | { method: "release_view" }))

function nativeError(value: unknown, depth = 0): value is NativeBackendError {
  const error = object(value)
  return depth <= 32 && !!error
    && exactly(error, ["source", "operation", "type", "message", "data", "causes"])
    && typeof error.source === "string"
    && typeof error.operation === "string" && typeof error.type === "string"
    && typeof error.message === "string"
    && Array.isArray(error.data) && Array.isArray(error.causes)
    && error.causes.every(cause => nativeError(cause, depth + 1))
}
/** Native Desktop rows cross a process boundary. Validate the discriminant
 * and identity before exposing the canonical row without rewriting it. */
function renderItem(value: unknown): boolean {
  const row = object(value)
  if (!row || typeof row.id !== "string" || !row.id) return false
  if (row.type === "user" || row.type === "reply" || row.type === "thinking")
    return typeof row.content === "string"
  if (row.type === "tool")
    return typeof row.name === "string" && object(row.payload) !== null
  if (row.type === "generated_image")
    return Array.isArray(row.images) && row.images.length <= 240
      && (row.status === undefined || row.status === "running"
        || row.status === "generating" || row.status === "completed" || row.status === "failed")
      && (row.images.length > 0 || row.status === "running"
        || row.status === "generating" || row.status === "failed")
      && (row.status !== "running" && row.status !== "generating"
        && row.status !== "failed" || row.images.length === 0)
      && row.images.every(image => {
        const item = object(image)
        return !!item && typeof item.id === "string" && /^[a-f0-9]{64}$/.test(item.id)
          && typeof item.mime === "string" && /^image\/(png|jpeg|webp|gif)$/.test(item.mime)
          && typeof item.size === "number" && Number.isSafeInteger(item.size) && item.size > 0
      })
  if (row.type === "file_changes")
    return typeof row.conversationId === "string" && typeof row.sendId === "string"
      && Array.isArray(row.files) && row.files.every(file => {
        const item = object(file)
        return !!item && typeof item.path === "string"
          && typeof item.additions === "number" && typeof item.deletions === "number"
          && typeof item.edits === "number"
      }) && typeof row.additions === "number" && typeof row.deletions === "number"
      && !!object(row.undo)
      && ["idle", "running", "settled", "completed"].includes(String(object(row.undo)?.status))
      && Array.isArray(object(row.undo)?.history)
  if (row.type === "session_duration")
    return typeof row.sendId === "string"
      && Number.isSafeInteger(row.firstAiRowAtMs)
      && Number.isSafeInteger(row.sessionEndedAtMs)
      && (row.sessionEndedAtMs as number) >= (row.firstAiRowAtMs as number)
      && (row.finalized === undefined || typeof row.finalized === "boolean")
      && (row.rating === undefined || row.rating === null
        || row.rating === "like" || row.rating === "dislike")
  return false
}
function pageResponse(value: unknown, requestId: number): value is NativePageReceipt {
  const result = object(value)
  return !!result && exactly(result, ["requestId", "hasMore", "hasOlder", "hasNewer"])
    && result.requestId === requestId && typeof result.hasMore === "boolean"
    && typeof result.hasOlder === "boolean" && typeof result.hasNewer === "boolean"
}
/** The one canonical Native page mutation is batch + page receipt. Generic
 * render events, arbitrary batches and stale page receipts are never ACKs. */
function pageChange(value: unknown, requested: NativePageRequest): value is NativePageChange {
  const change = object(value)
  if (!change || !exactly(change, ["type", "direction", "mutations", "response"])
    || change.type !== "batch" || change.direction !== requested.direction
    || !pageResponse(change.response, requested.requestId)
    || !Array.isArray(change.mutations) || change.mutations.length < 1
    || change.mutations.length > 2) return false
  const first = object(change.mutations[0])
  if (!first || !exactly(first, ["type", "items"])
    || first.type !== (requested.direction === "older" ? "prepend" : "append")
    || !Array.isArray(first.items) || first.items.length > 240
    || !first.items.every(renderItem)) return false
  if (change.mutations.length === 1) return true
  const trim = object(change.mutations[1])
  return !!trim && exactly(trim, ["type", "count"])
    && trim.type === (requested.direction === "older" ? "trim_end" : "trim_start")
    && typeof trim.count === "number" && Number.isSafeInteger(trim.count)
    && trim.count > 0 && trim.count <= 240
}
function resyncActivity(value: unknown, conversationId: string): boolean {
  const item = object(value)
  return !!item && item.conversationId === conversationId
    && typeof item.sendId === "string" && !!item.sendId
    && (item.status === "running" || item.status === "completed" || item.status === "failed")
}
function resyncConversation(value: unknown): boolean {
  const item = object(value)
  return !!item && typeof item.id === "string" && !!item.id
    && typeof item.repositoryPath === "string" && typeof item.title === "string"
}
function resyncOptional(body: Record<string, unknown>): boolean {
  if (body.usage !== undefined) {
    const usage = object(body.usage)
    if (!usage || !exactly(usage, ["used", "limit"])
      || !Number.isSafeInteger(usage.used) || !Number.isSafeInteger(usage.limit)) return false
  }
  if (body.persistenceIssue !== undefined && body.persistenceIssue !== null) {
    const issue = object(body.persistenceIssue)
    if (!issue || !exactly(issue, ["pending", "failure"])
      || !Number.isSafeInteger(issue.pending) || !nativeError(issue.failure)) return false
  }
  if (body.errorNotices !== undefined && (!Array.isArray(body.errorNotices)
    || !body.errorNotices.every(value => {
      const notice = object(value)
      return !!notice && exactly(notice, ["id", "error"])
        && typeof notice.id === "string" && !!notice.id && nativeError(notice.error)
    }))) return false
  return true
}

export function createChatWorkspaceViewPort(options: NativeViewOptions) {
  const selected = config(options)
  async function call(request: NativeRequest): Promise<unknown> {
    if (selected.signal?.aborted)
      return failure(request.method, "unknown_outcome", "View owner already stopped")
    const abort = new AbortController()
    let rejectDeadline!: (cause: NativeViewFault) => void
    const deadline = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject
    })
    const terminate = () => {
      rejectDeadline(ownedFault(request.method, "unknown_outcome",
        "Native View operation timed out or was interrupted; do not retry"))
      abort.abort()
    }
    const timer = setTimeout(terminate, selected.timeoutMs)
    selected.signal?.addEventListener("abort", terminate, { once: true })
    // Only an HHError parsed from an accepted Backend Result may escape
    // unchanged. An injected fetch/network error that resembles HHError is
    // still an unknown transport outcome.
    let provenBackendError: object | undefined
    try {
      const response = await Promise.race([deadline, (async () => {
        const result = await selected.fetchImpl(selected.apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json",
            Accept: "application/json", "X-HH-Gateway-Owner": selected.token },
          body: JSON.stringify({ request }), signal: abort.signal,
          cache: "no-store", credentials: "omit", redirect: "error",
        })
        // Bound bytes while reading, not after response.text() has already
        // allocated an attacker-sized body in Server RAM.
        const reader = result.body?.getReader()
        if (!reader) return { text: "", ok: result.ok }
        const chunks: Buffer[] = []
        let size = 0
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > 8 * 1024 * 1024) {
              // Stop receiving the untrusted response immediately. The View
              // side effect may still have happened, so the result is unknown.
              abort.abort()
              return failure(request.method, "unknown_outcome", "Native View response is oversized")
            }
            chunks.push(Buffer.from(value))
          }
          return { text: new TextDecoder("utf-8", { fatal: true })
            .decode(Buffer.concat(chunks, size)), ok: result.ok }
        } finally { reader.releaseLock() }
      })()])
      if (!response.ok)
        return failure(request.method, "unknown_outcome", "Backend View HTTP receipt was not accepted")
      let parsed: unknown
      try { parsed = JSON.parse(response.text) }
      catch { return failure(request.method, "unknown_outcome", "Malformed native View reply") }
      const result = object(parsed)
      if (!result || !exactly(result, ["value", "error"]))
        return failure(request.method, "unknown_outcome", "Invalid native Result envelope")
      // Preserve original Backend HHError, but do NOT classify state mutation
      // as definitely unapplied on an error, timeout or transport disconnect.
      if (result.value === null && nativeError(result.error)) {
        provenBackendError = result.error
        throw result.error
      }
      if (result.error !== null)
        return failure(request.method, "unknown_outcome", "Backend View response was not accepted")
      return result.value
    } catch (cause) {
      if (cause instanceof NativeViewFault && ownedFaults.has(cause)
        || cause === provenBackendError) throw cause
      return failure(request.method, "unknown_outcome",
        "Backend View transport outcome is unknown; no native replay")
    } finally {
      clearTimeout(timer)
      selected.signal?.removeEventListener("abort", terminate)
    }
  }
  return {
    async open(value: NativeViewIdentity): Promise<NativeViewSelection> {
      const scope = owner(value)
      const result = object(await call({ method: "open", secondary: true, ...scope }))
      if (!result || !Object.keys(result).every(key =>
        ["model_id", "reasoning_effort"].includes(key))
        || typeof result.model_id !== "string" || !result.model_id
        || result.model_id.length > 256
        || (result.reasoning_effort !== undefined
          && (typeof result.reasoning_effort !== "string"
            || !result.reasoning_effort || result.reasoning_effort.length > 256)))
        return failure("open", "unknown_outcome", "Native View open selection is invalid")
      return { model_id: result.model_id,
        ...(result.reasoning_effort === undefined ? {}
          : { reasoning_effort: result.reasoning_effort as string }) }
    },
    async page(value: NativeViewIdentity & Readonly<{ page: NativePageRequest }>):
      Promise<NativePageChange | false> {
      const input = object(value)
      if (!input || !exactly(input, ["conversationId", "viewId", "page"]))
        return failure("page", "invalid_argument", "View page owner has extra or missing fields")
      const scope = owner({ conversationId: input.conversationId, viewId: input.viewId })
      const page = pageInput(input.page)
      const result = await call({ method: "page", ...scope, page })
      if (result !== false && !pageChange(result, page))
        return failure("page", "unknown_outcome",
          "Native Page receipt does not match requestId, direction and edge flags")
      return result
    },
    async resync(value: NativeViewIdentity): Promise<NativeViewResync | null> {
      const scope = owner(value)
      const result = await call({ method: "resync", ...scope })
      if (result === null) return null
      const body = object(result)
      if (!body || body.conversationId !== scope.conversationId
        || body.viewId !== scope.viewId || typeof body.atTail !== "boolean"
        || typeof body.status !== "string"
        || !Array.isArray(body.rows) || body.rows.length > 240
        || !body.rows.every(renderItem)
        || !Array.isArray(body.activities) || body.activities.length > 64
        || !body.activities.every(item => resyncActivity(item, scope.conversationId))
        || !Array.isArray(body.conversations)
        || !body.conversations.every(resyncConversation)
        || !Object.keys(body).every(key => ["conversationId", "viewId", "atTail",
          "rows", "activities", "conversations", "status", "usage",
          "persistenceIssue", "errorNotices"].includes(key))
        || !resyncOptional(body))
        return failure("resync", "unknown_outcome", "Native resync owner/rows are invalid")
      return body as NativeViewResync
    },
    async release(value: NativeViewIdentity) {
      const scope = owner(value)
      const result = await call({ method: "release_view", ...scope })
      if (typeof result !== "boolean")
        return failure("release_view", "unknown_outcome", "Invalid native View release receipt")
      return result
    },
  }
}
