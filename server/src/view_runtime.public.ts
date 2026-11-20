import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { openViewIdLedger } from "@hh/view-id-ledger"
import { createChatWorkspaceViewPort } from "@hh/harness-gateway/chat-workspace-view"
import type { NativePageRequest } from "@hh/harness-gateway/chat-workspace-view"
import type { ViewPageBackendRequest } from "@hh/harness-gateway/view-command"

/** Structural composition contract. No Public -> Public internal dependency. */
export type ServerViewPrincipal = Readonly<{ userId: string; clientId: string }>
export type ServerViewBackend = Readonly<{
  backendId: string; apiUrl: string; ownerToken?: string; timeoutMs?: number
}>
export type ServerViewUser = Readonly<{
  userId: string; clientIds: readonly string[]
  conversations: readonly Readonly<{ conversationId: string; backendId: string }>[]
}>

export type ServerViewRuntimeOptions = Readonly<{
  dbFile: string
  backends: readonly ServerViewBackend[]
  users: readonly ServerViewUser[]
}>
export class ServerViewFault extends Error {
  readonly source = "harness_server"
  readonly data: readonly unknown[] = []
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string, message: string) {
    super(message); this.name = "ServerViewFault"
  }
}
function fail(operation: string, type: string, message: string): never {
  throw new ServerViewFault(operation, type, message)
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype)
    return fail("validate", "invalid_argument", "Expected exact ordinary object")
  return value as Record<string, unknown>
}
function exactly(value: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(value).length !== keys.length
    || keys.some(key => !Object.hasOwn(value, key)))
    return fail("validate", "invalid_argument", "Unexpected/missing identity fields")
}
function id(value: unknown, name: string): string {
  if (typeof value !== "string" || !value
    || Buffer.byteLength(value, "utf8") > 256 || value.includes("\0"))
    return fail("validate", "invalid_argument", name + " is invalid")
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i)
    if (unit < 32 || unit === 127 || unit >= 128 && unit <= 159)
      return fail("validate", "invalid_argument", name + " contains controls")
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return fail("validate", "invalid_argument", name + " has invalid UTF-16")
    } else if (unit >= 0xdc00 && unit <= 0xdfff)
      return fail("validate", "invalid_argument", name + " has invalid UTF-16")
  }
  return value
}
function principal(input: unknown): ServerViewPrincipal {
  const value = record(input)
  exactly(value, ["userId", "clientId"])
  return { userId: id(value.userId, "userId"), clientId: id(value.clientId, "clientId") }
}
function scope(input: unknown): { conversationId: string; viewId: string } {
  const value = record(input)
  exactly(value, ["conversationId", "viewId"])
  return { conversationId: id(value.conversationId, "conversationId"),
    viewId: id(value.viewId, "viewId") }
}
function checkedPage(input: unknown): NativePageRequest {
  const page = record(input)
  exactly(page, ["type", "requestId", "direction"])
  if (page.type !== "page" || !Number.isSafeInteger(page.requestId)
    || typeof page.requestId !== "number" || page.requestId <= 0
    || (page.direction !== "older" && page.direction !== "newer"))
    return fail("page", "invalid_argument", "Native Page needs a positive requestId and direction")
  return { type: "page", requestId: page.requestId,
    direction: page.direction }
}
/** Exact page reply shape is identical to the canonical Chat Workspace
 * pageRpcChange contract. Never mark a durable paging fence as completed
 * based on a generic HTTP 200, a busy/false reply, or a mismatched cursor. */
function nativePageApplied(raw: unknown, page: NativePageRequest): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const value = raw as Record<string, unknown>
  if (value.type !== "batch" || value.direction !== page.direction
    || !Array.isArray(value.mutations)) return false
  const receipt = value.response
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false
  const result = receipt as Record<string, unknown>
  return result.requestId === page.requestId
    && typeof result.hasMore === "boolean"
    && typeof result.hasOlder === "boolean"
    && typeof result.hasNewer === "boolean"
}
type NativePort = ReturnType<typeof createChatWorkspaceViewPort>
type UserMap = Map<string, { clients: Set<string>; conversations: Map<string, string> }>
type ViewDeliveryMode = "legacy" | "gateway"
/** Version 8 UUID stays compatible with the SDK's `view-<UUID>` contract.
 * Existing legacy server-generated IDs are strictly version 4. */
function gatewayUuid(id: string): string {
  return id.slice(0, 14) + "8" + id.slice(15)
}
function isGatewayViewId(value: string): boolean {
  return /^view-[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}
function isLegacyViewId(value: string): boolean {
  return /^view-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

/** Server-owned mode journal, independent from the reusable View-ID ledger.
 * A missing mode is a preexisting legacy View. Gateway opt-in is immutable
 * and committed BEFORE the native View can open or receive any Page call. */
const MODE_SCHEMA = "CREATE TABLE server_view_delivery_modes("
  + "backend_id TEXT NOT NULL,view_id TEXT NOT NULL,"
  + "mode TEXT NOT NULL CHECK(mode IN ('gateway')),"
  + "PRIMARY KEY(backend_id,view_id),"
  + "FOREIGN KEY(backend_id,view_id) REFERENCES view_claims(backend_id,view_id))"

/** Server-only capability. The backing native View is NOT a new Session owner;
 * all history mutations and row mapping remain inside the canonical Backend.
 *
 * The SQLite lifecycle is a rights/dispatch fence: a released View may still
 * have an orphan Native RAM allocation if its release HTTP ACK was lost.
 */
export function openServerViewRuntime(options: ServerViewRuntimeOptions) {
  if (!options || typeof options.dbFile !== "string" || !options.dbFile
    || !Array.isArray(options.backends) || !options.backends.length
    || !Array.isArray(options.users) || !options.users.length)
    return fail("open", "invalid_argument", "Trusted View runtime config required")
  const backendPorts = new Map<string, NativePort>()
  for (const backend of options.backends) {
    const backendId = id(backend?.backendId, "backendId")
    if (backendPorts.has(backendId))
      return fail("open", "duplicate_identity", "Duplicated Backend View owner")
    if (!backend.ownerToken)
      return fail("open", "managed_backend_required",
        "Native View operation requires a server-owned managed Backend token")
    backendPorts.set(backendId, createChatWorkspaceViewPort({
      apiUrl: backend.apiUrl, ownerToken: backend.ownerToken,
      timeoutMs: backend.timeoutMs,
    }))
  }
  const users: UserMap = new Map()
  for (const entry of options.users) {
    const userId = id(entry?.userId, "userId")
    if (users.has(userId) || !Array.isArray(entry.clientIds)
      || !entry.clientIds.length || !Array.isArray(entry.conversations)
      || !entry.conversations.length)
      return fail("open", "invalid_argument", "Invalid View user configuration")
    const clients = new Set<string>()
    const conversations = new Map<string, string>()
    for (const item of entry.clientIds) {
      const clientId = id(item, "clientId")
      if (clients.has(clientId)) return fail("open", "duplicate_identity", "Repeated View device")
      clients.add(clientId)
    }
    for (const item of entry.conversations) {
      const conversationId = id(item?.conversationId, "conversationId")
      const backendId = id(item?.backendId, "backendId")
      if (conversations.has(conversationId) || !backendPorts.has(backendId))
        return fail("open", "invalid_argument", "Invalid View conversation assignment")
      conversations.set(conversationId, backendId)
    }
    users.set(userId, { clients, conversations })
  }
  const viewIds = openViewIdLedger(options.dbFile + ".view-ids.sqlite")
  const deliveryModes = (() => {
    let db: DatabaseSync | null = null
    try {
      // Share the physical SQLite journal with the canonical View claim. An
      // independent sidecar could be lost/restored separately and accidentally
      // treat an existing Gateway View as legacy after a partial restore.
      db = new DatabaseSync(options.dbFile + ".view-ids.sqlite", { timeout: 15_000 })
      db.exec("PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL;"
        + " PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON")
      const existing = db.prepare("SELECT sql FROM sqlite_master"
        + " WHERE type='table' AND name='server_view_delivery_modes'")
        .get() as { sql: string } | undefined
      if (existing && existing.sql !== MODE_SCHEMA)
        return fail("open", "schema_mismatch", "View delivery mode schema differs")
      if (!existing) db.exec(MODE_SCHEMA)
      return db
    } catch (cause) {
      try { db?.close() } finally { viewIds.close() }
      if (cause instanceof ServerViewFault) throw cause
      return fail("open", "storage_unavailable", "Cannot open the durable View delivery mode journal")
    }
  })()
  const gatewayModeInsert = deliveryModes.prepare("INSERT INTO server_view_delivery_modes"
    + "(backend_id,view_id,mode) VALUES (?,?,'gateway')")
  const gatewayModeLookup = deliveryModes.prepare("SELECT mode FROM server_view_delivery_modes"
    + " WHERE backend_id=? AND view_id=?")
  function deliveryMode(backendId: string, viewId: string): ViewDeliveryMode {
    const found = gatewayModeLookup.get(backendId, viewId) as { mode: unknown } | undefined
    // ID prefix protects the implicit legacy migration rule: an opened
    // Gateway View cannot gain legacy Page rights even if its mode row is
    // missing after an unexpected storage rollback or partial corruption.
    if (!found) {
      if (!isLegacyViewId(viewId))
        return fail("page", "schema_mismatch", "Unknown or missing immutable View delivery mode")
      return "legacy"
    }
    if (!isGatewayViewId(viewId))
      return fail("page", "schema_mismatch", "Legacy View has an unexpected Gateway mode")
    if (found.mode !== "gateway")
      return fail("page", "schema_mismatch", "View delivery mode is invalid")
    return "gateway"
  }
  const pending = new Set<string>()
  let closed = false
  function live() {
    if (closed) fail("view", "closed", "Server View runtime is closed")
  }
  function authorized(candidate: ServerViewPrincipal, conversationId: string): {
    userId: string; clientId: string; backendId: string; conversationId: string
  } {
    live()
    const bound = principal(candidate)
    const known = users.get(bound.userId)
    if (!known?.clients.has(bound.clientId))
      return fail("authorize", "permission_denied", "View principal is not a configured device")
    const backendId = known.conversations.get(conversationId)
    if (!backendId) return fail("authorize", "permission_denied",
      "Device has no access to this conversation")
    return { ...bound, backendId, conversationId }
  }
  function owned(candidate: ServerViewPrincipal, input: unknown) {
    const value = scope(input)
    const route = authorized(candidate, value.conversationId)
    const lease = viewIds.lookup({ backendId: route.backendId, viewId: value.viewId })
    if (!lease || lease.userId !== route.userId || lease.clientId !== route.clientId
      || lease.conversationId !== value.conversationId)
      return fail("view", "permission_denied", "View ID is not bound to this device")
    return { lease, route, port: backendPorts.get(route.backendId)! }
  }
  async function exclusively<T>(key: string, action: () => Promise<T>): Promise<T> {
    if (pending.has(key))
      return fail("view", "view_busy", "A View operation is already in flight")
    pending.add(key)
    try { return await action() }
    finally { pending.delete(key) }
  }
  async function performPage(candidate: ServerViewPrincipal, request: Readonly<{
    conversationId: string; viewId: string; page: NativePageRequest
  }>, expectedMode: ViewDeliveryMode) {
    const input = record(request)
    exactly(input, ["conversationId", "viewId", "page"])
    const { lease, port } = owned(candidate, {
      conversationId: input.conversationId, viewId: input.viewId,
    })
    if (deliveryMode(lease.backendId, lease.viewId) !== expectedMode)
      return fail("page", "delivery_mode_conflict", "This View has another immutable Page delivery path")
    if (lease.lifecycle !== "opened")
      return fail("page", "view_unavailable", "View is not proven opened")
    const page = checkedPage(input.page)
    return exclusively(lease.viewId, async () => {
      const identity = {
        backendId: lease.backendId, viewId: lease.viewId,
        conversationId: lease.conversationId, userId: lease.userId,
        clientId: lease.clientId, requestId: page.requestId,
        direction: page.direction,
      }
      // Shared native fence for legacy HTTP Page and verified Gateway Page.
      // Commit before Native I/O; an uncertain result blocks all later pages.
      viewIds.beginPage(identity)
      const result = await port.page({
        conversationId: lease.conversationId, viewId: lease.viewId, page,
      })
      if (!nativePageApplied(result, page))
        return fail("page", "unknown_outcome",
          "Native Page lacks exact request/edge proof; View paging remains unresolved")
      viewIds.finishPage(identity)
      return result
    })
  }
  async function openWithMode(candidate: ServerViewPrincipal,
    request: Readonly<{ conversationId: string }>, mode: ViewDeliveryMode) {
    const input = record(request)
    exactly(input, ["conversationId"])
    const route = authorized(candidate, id(input.conversationId, "conversationId"))
    // The ID claim precedes the mode, and both precede Native I/O. A crash
    // between the two commits leaves an unopened orphan, never a retried open.
    const uuid = randomUUID()
    const viewId = "view-" + (mode === "gateway" ? gatewayUuid(uuid) : uuid)
    const claim = viewIds.claim({ ...route, viewId })
    if (claim.status !== "claimed")
      return fail("open", "duplicate_identity", "Generated View ID is already claimed")
    if (mode === "gateway") gatewayModeInsert.run(route.backendId, viewId)
    const port = backendPorts.get(route.backendId)!
    const selection = await exclusively(viewId, () =>
      port.open({ conversationId: route.conversationId, viewId }))
    viewIds.markOpened({ ...route, viewId })
    return { viewId, conversationId: route.conversationId,
      state: "opened" as const, selection }
  }
  return {
    async open(candidate: ServerViewPrincipal, request: Readonly<{ conversationId: string }>) {
      return openWithMode(candidate, request, "legacy")
    },
    /** Trusted Server composition only. An immutable Gateway-only View cannot
     * be paged through the legacy private HTTP handler after any restart. */
    async openForGateway(candidate: ServerViewPrincipal,
      request: Readonly<{ conversationId: string }>) {
      return openWithMode(candidate, request, "gateway")
    },
    async resync(candidate: ServerViewPrincipal, request: Readonly<{
      conversationId: string; viewId: string
    }>) {
      const { lease, port } = owned(candidate, request)
      if (lease.lifecycle !== "opened" && lease.lifecycle !== "paging")
        return fail("resync", "view_unavailable", "View is not proven opened")
      return exclusively(lease.viewId, () =>
        port.resync({ conversationId: lease.conversationId, viewId: lease.viewId }))
    },
    async page(candidate: ServerViewPrincipal, request: Readonly<{
      conversationId: string; viewId: string; page: NativePageRequest
    }>) {
      return performPage(candidate, request, "legacy")
    },
    /** Trusted Gateway callback. The caller has already verified all four-hop
     * journal identities. Re-authorize the persisted View/backend/device here,
     * then use the SAME Native Page ledger fence as legacy private HTTP.
     * This callback is not a client endpoint or a priority dispatcher. */
    async pageFromGateway(request: ViewPageBackendRequest) {
      const input = record(request)
      exactly(input, ["userId", "backendId", "clientId", "conversationId",
        "viewId", "requestId", "pageRequestId", "direction"])
      const candidate = principal({ userId: input.userId, clientId: input.clientId })
      const conversationId = id(input.conversationId, "conversationId")
      const viewId = id(input.viewId, "viewId")
      const backendId = id(input.backendId, "backendId")
      const requestId = id(input.requestId, "requestId")
      if (!/^view-request:[0-9a-f]{64}$/.test(requestId))
        return fail("page", "invalid_argument", "Gateway Page forwarding identity is invalid")
      const authorizedRoute = authorized(candidate, conversationId)
      if (authorizedRoute.backendId !== backendId)
        return fail("page", "permission_denied", "Gateway Page backend differs from configured owner")
      const page = checkedPage({ type: "page", requestId: input.pageRequestId,
        direction: input.direction })
      await performPage(candidate, { conversationId, viewId, page }, "gateway")
      return { status: "applied" as const, viewId,
        pageRequestId: page.requestId, direction: page.direction }
    },
    /** Revoke rights BEFORE native cleanup. Native HTTP loss cannot revive or
     * retry the View, even when its actual RAM cleanup remains unknown. */
    async release(candidate: ServerViewPrincipal, request: Readonly<{
      conversationId: string; viewId: string
    }>) {
      const { lease, route, port } = owned(candidate, request)
      if (lease.lifecycle === "released")
        return { revoked: true as const, nativeCleanup: "unknown" as const }
      return exclusively(lease.viewId, async () => {
        viewIds.markReleased({ ...route, viewId: lease.viewId })
        const nativeCleaned = await port.release({
          conversationId: lease.conversationId, viewId: lease.viewId,
        })
        return { revoked: true as const,
          nativeCleanup: nativeCleaned ? "applied" as const : "unknown" as const }
      })
    },
    /** Immutable trusted View→device mapping for the Backend source relay.
     * Even released views can route their already committed source events
     * to the ORIGINAL owner, never another device. */
    viewOwner(query: Readonly<{ backendId: string; conversationId: string; viewId: string }>) {
      live()
      const input = record(query)
      exactly(input, ["backendId", "conversationId", "viewId"])
      const backendId = id(input.backendId, "backendId")
      const conversationId = id(input.conversationId, "conversationId")
      const viewId = id(input.viewId, "viewId")
      const lease = viewIds.lookup({ backendId, viewId })
      if (!lease || lease.conversationId !== conversationId) return null
      const configured = users.get(lease.userId)
      if (!configured?.clients.has(lease.clientId)
        || configured.conversations.get(conversationId) !== backendId) return null
      return { userId: lease.userId, clientId: lease.clientId }
    },
    lookup(candidate: ServerViewPrincipal, request: Readonly<{
      conversationId: string; viewId: string
    }>) {
      const { lease } = owned(candidate, request)
      return { viewId: lease.viewId, conversationId: lease.conversationId,
        lifecycle: lease.lifecycle }
    },
    /** Admission-only lease attestation for the shared Gateway scheduler.
     * A duplicate already admitted request may be read while lifecycle is
     * paging, but a NEW request must be admitted only when opened. */
    authorizeGatewayPage(candidate: ServerViewPrincipal, request: Readonly<{
      conversationId: string; viewId: string
    }>) {
      const { lease } = owned(candidate, request)
      if (deliveryMode(lease.backendId, lease.viewId) !== "gateway")
        return fail("view_admission", "delivery_mode_conflict",
          "Legacy Page View cannot enter the Gateway command scheduler")
      return { backendId: lease.backendId, lifecycle: lease.lifecycle }
    },
    close() {
      if (closed) return
      if (pending.size) return fail("close", "in_flight", "Cannot close View ledger during native I/O")
      try { viewIds.close() }
      finally { deliveryModes.close(); closed = true }
    },
  }
}
