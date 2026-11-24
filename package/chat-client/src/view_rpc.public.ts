import type { ClientChange, ClientSnapshot } from "./types.js"

export type ClientViewPageInput = Readonly<{
  type: "page"; requestId: number; direction: "older" | "newer"
}>
export type ClientViewScope = Readonly<{ conversationId: string; viewId: string }>
export type ClientViewPort = Readonly<{
  open(input: Readonly<{ conversationId: string }>): Promise<unknown>
  page(input: ClientViewScope & Readonly<{ page: ClientViewPageInput }>): Promise<unknown>
  resync(input: ClientViewScope): Promise<unknown>
  release(input: ClientViewScope): Promise<unknown>
}>
export type ClientViewOptions = Readonly<{
  conversationId: string
  port: ClientViewPort
  /** Caller applies the canonical Backend page to its existing keyed buffer. */
  applyPage(change: ClientChange): void | Promise<void>
  /** Caller uses its existing createResyncController; never invents history. */
  applyResync(snapshot: ClientSnapshot): void | Promise<void>
}>
export class ClientViewFault extends Error {
  readonly source = "chat_client"
  readonly data: readonly unknown[] = []
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string, message: string) {
    super(message)
    this.name = "ClientViewFault"
  }
}
function fail(operation: string, type: string, message: string): never {
  throw new ClientViewFault(operation, type, message)
}
function object(value: unknown): Record<string, unknown> | null {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    ? value as Record<string, unknown> : null
}
function exact(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field))
}
function conversation(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 256
    || [...value].some(char => char.codePointAt(0)! < 32))
    return fail("configure", "invalid_argument", "Conversation is invalid")
  return value
}
function canonicalPage(raw: unknown, requested: ClientViewPageInput): ClientChange {
  const value = object(raw)
  const reply = value && object(value.response)
  if (!value || !reply || !Array.isArray(value.mutations)
    || value.type !== "batch" || value.direction !== requested.direction
    || !exact(reply, ["requestId", "hasMore", "hasOlder", "hasNewer"])
    || reply.requestId !== requested.requestId
    || typeof reply.hasMore !== "boolean"
    || typeof reply.hasOlder !== "boolean" || typeof reply.hasNewer !== "boolean")
    return fail("page", "unknown_outcome", "Native Page result lacks exact request/direction/edge proof")
  return raw as ClientChange
}
function canonicalSnapshot(raw: unknown, scope: ClientViewScope): ClientSnapshot {
  const value = object(raw)
  if (!value || value.conversationId !== scope.conversationId
    || value.viewId !== scope.viewId || typeof value.atTail !== "boolean"
    || ((value.hasOlder !== undefined || value.hasNewer !== undefined)
      && (typeof value.hasOlder !== "boolean" || typeof value.hasNewer !== "boolean"))
    || !Array.isArray(value.rows) || value.rows.length > 240
    || !Array.isArray(value.activities) || value.activities.length > 64)
    return fail("resync", "invalid_response", "Native resync belongs to another View or is unbounded")
  return raw as ClientSnapshot
}

/** UI intent state machine. Never resets a page on unknown Native outcome. */
export function createClientViewRpc(options: ClientViewOptions) {
  if (!options || !object(options) || !options.port
    || typeof options.port.open !== "function"
    || typeof options.port.page !== "function"
    || typeof options.port.resync !== "function"
    || typeof options.port.release !== "function"
    || typeof options.applyPage !== "function"
    || typeof options.applyResync !== "function")
    return fail("configure", "invalid_argument", "Trusted View port and client buffer required")
  const conversationId = conversation(options.conversationId)
  let state: "new" | "opening" | "opened" | "paging" | "uncertain" | "released" = "new"
  let viewId: string | null = null
  let busy = false
  const usedIds = new Set<number>()
  async function exclusive<T>(operation: string, action: () => Promise<T>): Promise<T> {
    if (busy) return fail(operation, "busy", "Another View RPC is active")
    busy = true
    try { return await action() }
    finally { busy = false }
  }
  function scope(): ClientViewScope {
    if (!viewId) return fail("view", "unavailable", "View has no proven server ID")
    return { conversationId, viewId }
  }
  return {
    /** One open attempt per controller. Lost ACK may mean Native opened. */
    async open() {
      if (state !== "new") return fail("open", "reconcile_required", "Open attempt cannot repeat")
      return exclusive("open", async () => {
        state = "opening"
        try {
          const raw = object(await options.port.open({ conversationId }))
          const selection = raw && object(raw.selection)
          if (!raw || !exact(raw, ["viewId", "conversationId", "state", "selection"])
            || raw.state !== "opened" || raw.conversationId !== conversationId
            || typeof raw.viewId !== "string"
            || !/^view-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(raw.viewId)
            || !selection || typeof selection.model_id !== "string")
            return fail("open", "unknown_outcome", "Open lacks server-owned View identity")
          viewId = raw.viewId
          state = "opened"
          return { conversationId, viewId, selection }
        } catch (cause) {
          state = "uncertain"
          throw cause
        }
      })
    },
    /** Applies exactly the original Native page receipt, not a synthetic row. */
    async page(input: ClientViewPageInput) {
      if (state !== "opened") return fail("page", "reconcile_required", "View cannot page")
      if (!input || input.type !== "page" || !Number.isSafeInteger(input.requestId)
        || input.requestId <= 0 || (input.direction !== "older" && input.direction !== "newer")
        || Object.keys(input).length !== 3)
        return fail("page", "invalid_argument", "Page request must be exact and positive")
      if (usedIds.has(input.requestId))
        return fail("page", "duplicate_identity", "Page request ID cannot be replayed")
      return exclusive("page", async () => {
        state = "paging"
        usedIds.add(input.requestId)
        try {
          const change = canonicalPage(await options.port.page({ ...scope(), page: input }), input)
          await options.applyPage(change)
          state = "opened"
          return change
        } catch (cause) {
          state = "uncertain"
          throw cause
        }
      })
    },
    /** Read-only diagnosis allowed after an uncertain page, never clears it. */
    async resync() {
      if (state !== "opened" && state !== "uncertain")
        return fail("resync", "unavailable", "No confirmed View for resync")
      return exclusive("resync", async () => {
        const snapshot = canonicalSnapshot(await options.port.resync(scope()), scope())
        await options.applyResync(snapshot)
        return snapshot
      })
    },
    /** Revokes local rights BEFORE HTTP; a lost release ACK cannot re-enable. */
    async release() {
      if (state === "released") return fail("release", "closed", "View already revoked")
      if (!viewId) return fail("release", "unavailable", "No known View ID to revoke")
      return exclusive("release", async () => {
        state = "released"
        const value = object(await options.port.release(scope()))
        if (!value || !exact(value, ["revoked", "nativeCleanup"])
          || value.revoked !== true
          || value.nativeCleanup !== "applied" && value.nativeCleanup !== "unknown")
          return fail("release", "unknown_outcome", "Revocation proof is invalid")
        return value
      })
    },
    current() { return { conversationId, viewId, state, busy } },
  }
}
