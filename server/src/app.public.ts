import { isAbsolute } from "node:path"
import { openDraftIdLedger } from "@hh/draft-id-ledger"
import { openSendIdLedger } from "@hh/send-id-ledger"
import { openGatewayTransport } from "@hh/harness-gateway"
import type {
  BackendEvent, BackendPort, ClientCommand, GatewayRoute, HopDirection,
} from "@hh/harness-gateway"
import type {
  VerifiedViewRoute, ViewPageCommand, ViewPageTransportReceipt,
} from "@hh/harness-gateway/view-command"
import {
  openPriorityGatewayRuntime,
} from "@hh/harness-gateway/priority-runtime"
import type { ViewCommandTransportPort } from "@hh/harness-gateway/priority-runtime"
import {
  classifyChatWorkspaceHttpFailure, createChatWorkspaceHttpBackendPort,
} from "@hh/harness-gateway/chat-workspace-http-backend"

/** The server config owner supplies all identities, backend addresses and DB paths. */
export type ServerBackendConfig = Readonly<{
  backendId: string
  apiUrl: string
  timeoutMs?: number
  /** Only supplied from server-owned child launch; never deserialize client JSON. */
  ownerToken?: string
}>
export type ServerUserConfig = Readonly<{
  userId: string
  clientIds: readonly string[]
  conversations: readonly Readonly<{ conversationId: string; backendId: string }>[]
}>
export type ServerPrincipal = Readonly<{ userId: string; clientId: string }>
export type ServerSubmitRequest = Readonly<{
  requestId: string
  command: ClientCommand
}>
export type ServerReceiptRequest = Readonly<{
  requestId: string
  conversationId: string
  method: ClientCommand["method"]
}>
export type ServerViewPageRequest = Readonly<{
  requestId: string
  command: ViewPageCommand
}>
export type ServerViewAdmission = Readonly<{
  backendId: string
  lifecycle: "claimed" | "opened" | "paging" | "released"
}>
export type ServerAppOptions = Readonly<{
  dbFile: string
  streamEpoch: string
  backends: readonly ServerBackendConfig[]
  users: readonly ServerUserConfig[]
  /** Trusted Server composition only. Same Gateway scheduler as Session P0. */
  viewTransport?: ViewCommandTransportPort
  /** Must verify the immutable Server View lease, mode and device on EVERY admission. */
  authorizeViewPage?: (principal: ServerPrincipal, query: Readonly<{
    conversationId: string; viewId: string
  }>) => ServerViewAdmission
  /** Real client receipt consumer; unconfigured delivery fails closed. */
  applyClientViewReceipt?: (principal: ServerPrincipal,
    receipt: ViewPageTransportReceipt) => void | Promise<void>
  /** Only real sequenced backend events may be passed to this consumer. */
  applyClientEvent?: (principal: ServerPrincipal, event: BackendEvent) => void | Promise<void>
  /** Trusted Backend event relay: read-only positive proof, never a negative receipt. */
  sendEvidence?: (query: Readonly<{ backendId: string; conversationId: string;
    sendId: string }>) => Readonly<{
    state: "unknown" | "running" | "completed" | "failed" | "persisted"
    activity?: Readonly<{ status: "running" | "completed" | "failed";
      sourceEpoch: string; sourceId: string; sourceSequence: string; messageId: string;
      bodyHash: string }>
    persisted?: Readonly<{ throughPosition: string; sourceEpoch: string;
      sourceId: string; sourceSequence: string; messageId: string; bodyHash: string }>
  }>
  /** Only a verified, stored Native draft_confirmed event is positive proof. */
  draftEvidence?: (query: Readonly<{ backendId: string; conversationId: string;
    draftId: string }>) => Readonly<{
    state: "unknown" | "confirmed"
    confirmed?: Readonly<{ sourceEpoch: string; sourceId: string;
      sourceSequence: string; messageId: string; bodyHash: string }>
  }>
  /** Correlation to INTERNAL Gateway→Backend request ID, never a client claim. */
  confirmEvidence?: (query: Readonly<{ backendId: string; conversationId: string;
    draftId: string; confirmRequestId: string }>) => Readonly<{
    state: "unknown" | "confirmed"
    confirmed?: Readonly<{ sourceEpoch: string; sourceId: string; sourceSequence: string;
      messageId: string; bodyHash: string; sendId: string; nativeTurnId: string }>
  }>
}>

export class ServerAppFault extends Error {
  readonly source = "harness_server"
  readonly data: readonly unknown[]
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string,
    message: string, data: readonly unknown[] = []) {
    super(message)
    this.name = "ServerAppFault"
    this.data = data
  }
}

function fail(operation: string, type: string, message: string): never {
  throw new ServerAppFault(operation, type, message)
}
function id(operation: string, label: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256
    || value.includes("\0")) return fail(operation, "invalid_argument", label + " is invalid")
  return value
}
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}
function checkedDraftId(operation: string, value: unknown): string {
  const draft = id(operation, "draftId", value)
  if (Buffer.byteLength(draft, "utf8") > 256 || draft.includes("\0"))
    return fail(operation, "invalid_argument", "Draft ID exceeds 256 UTF-8 bytes")
  for (let index = 0; index < draft.length; index++) {
    const code = draft.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = draft.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return fail(operation, "invalid_argument", "Unpaired surrogate in Draft ID")
    } else if (code >= 0xdc00 && code <= 0xdfff)
      return fail(operation, "invalid_argument", "Unpaired surrogate in Draft ID")
  }
  return draft
}
function draftText(operation: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")
    || Buffer.byteLength(value, "utf8") > 65536)
    return fail(operation, "invalid_argument", "Draft text must be 1..65536 UTF-8 bytes")
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return fail(operation, "invalid_argument", "Unpaired surrogate in draft text")
    } else if (code >= 0xdc00 && code <= 0xdfff)
      return fail(operation, "invalid_argument", "Unpaired surrogate in draft text")
  }
  return value
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("validate", "invalid_argument", "An object is required")
  return value as Record<string, unknown>
}
function exactFields(value: Record<string, unknown>, fields: readonly string[], operation: string) {
  if (Object.keys(value).length !== fields.length
    || fields.some(field => !Object.hasOwn(value, field)))
    return fail(operation, "invalid_argument", "Unexpected or missing request field")
}
function identityKey(userId: string, conversationId: string): string {
  return JSON.stringify([userId, conversationId])
}
type Lane = NonNullable<GatewayRoute["priorityLane"]>
function laneFor(method: ClientCommand["method"]): Lane {
  return method === "cancel" ? "stop"
    : method === "edit_draft" || method === "queue_draft"
      || method === "remove_draft" || method === "confirm_draft" ? "intervention"
      : method === "pause" ? "pause"
        : method === "send" ? "start"
        : fail("command", "unsupported_operation", "Unsupported server command")
}
function rankFor(lane: Lane): "P0" | "P1" | "P2" | "P3" {
  return lane === "stop" ? "P0" : lane === "intervention" ? "P1"
    : lane === "pause" ? "P2" : "P3"
}

/**
 * Reject foreign owner/priority fields rather than quietly forwarding them.
 * Rebuild the canonical Chat Workspace command using only the allowed fields.
 */
function normalizeCommand(value: unknown): ClientCommand {
  const input = object(value)
  const operation = "command"
  const conversationId = id(operation, "conversationId", input.conversationId)
  if (input.method === "edit_draft") {
    exactFields(input, ["method", "conversationId", "draftId", "text"], operation)
    const draftId = id(operation, "draftId", input.draftId)
    if (typeof input.text !== "string")
      return fail(operation, "invalid_argument", "Draft text must be a string")
    return { method: "edit_draft", conversationId, draftId, text: input.text }
  }
  if (input.method === "queue_draft") {
    exactFields(input, ["method", "conversationId", "input"], operation)
    const draft = object(input.input)
    exactFields(draft, ["id", "conversationId", "text"], operation)
    if (draft.conversationId !== conversationId)
      return fail(operation, "scope_mismatch", "Draft conversation differs from authorized route")
    const normalized = { id: checkedDraftId(operation, draft.id), conversationId,
      text: draftText(operation, draft.text) }
    if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > 64 * 1024)
      return fail(operation, "invalid_argument", "Draft payload exceeds 65536 UTF-8 bytes")
    return { method: "queue_draft", conversationId, input: normalized }
  }
  if (input.method === "remove_draft") {
    exactFields(input, ["method", "conversationId", "draftId"], operation)
    return { method: "remove_draft", conversationId,
      draftId: checkedDraftId(operation, input.draftId) }
  }
  if (input.method === "confirm_draft") {
    exactFields(input, ["method", "conversationId", "draftId"], operation)
    return { method: "confirm_draft", conversationId,
      draftId: checkedDraftId(operation, input.draftId) }
  }
  if (input.method === "pause") {
    exactFields(input, ["method", "conversationId", "sendId"], operation)
    return { method: "pause", conversationId, sendId: id(operation, "sendId", input.sendId) }
  }
  if (input.method === "cancel") {
    exactFields(input, ["method", "conversationId"], operation)
    return { method: "cancel", conversationId }
  }
  if (input.method === "send") {
    // Bounded V0 text-only Send. Every extra field must be introduced with a
    // separately reviewed transport contract (images, MCP references, etc.).
    exactFields(input, ["method", "conversationId", "input"], operation)
    const send = object(input.input)
    exactFields(send, ["type", "id", "conversationId", "text", "items"], operation)
    if (send.type !== "send" || send.conversationId !== conversationId)
      return fail(operation, "scope_mismatch", "Send conversation does not match authorized route")
    const sendId = id(operation, "sendId", send.id)
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sendId))
      return fail(operation, "invalid_argument", "Send ID has an unsafe or oversized format")
    if (typeof send.text !== "string" || !send.text.trim()
      || send.text.includes("\0") || Buffer.byteLength(send.text, "utf8") > 32 * 1024)
      return fail(operation, "invalid_argument", "Send text is empty or exceeds 32 KiB")
    // JSON.stringify normalizes unpaired UTF-16 surrogate code units. Reject
    // them before committing a digest so the exact admitted text is stable.
    for (let index = 0; index < send.text.length; index++) {
      const unit = send.text.charCodeAt(index)
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = send.text.charCodeAt(++index)
        if (!(next >= 0xdc00 && next <= 0xdfff))
          return fail(operation, "invalid_argument", "Send text contains an unpaired surrogate")
      } else if (unit >= 0xdc00 && unit <= 0xdfff)
        return fail(operation, "invalid_argument", "Send text contains an unpaired surrogate")
    }
    const items = object(send.items)
    exactFields(items, ["model_id", "access"], operation)
    const modelId = id(operation, "model_id", items.model_id)
    const access = id(operation, "access", items.access)
    if (modelId.trim() !== modelId || hasControlCharacters(modelId)
      || access.trim() !== access || hasControlCharacters(access))
      return fail(operation, "invalid_argument", "Send selection contains whitespace/control characters")
    return { method: "send", conversationId, input: {
      type: "send", id: sendId, conversationId, text: send.text,
      items: { model_id: modelId, access },
    } }
  }
  return fail(operation, "unsupported_operation",
    "Unsupported Gateway command")
}
function normalizeRequest(request: unknown): {
  requestId: string; command: ClientCommand
} {
  const input = object(request)
  exactFields(input, ["requestId", "command"], "submit")
  const requestId = id("submit", "requestId", input.requestId)
  return { requestId, command: normalizeCommand(input.command) }
}
function normalizeViewPageRequest(request: unknown): ServerViewPageRequest {
  const input = object(request)
  exactFields(input, ["requestId", "command"], "view_submit")
  const requestId = id("view_submit", "requestId", input.requestId)
  const command = object(input.command)
  exactFields(command, ["method", "conversationId", "viewId", "pageRequestId",
    "direction"], "view_submit")
  if (command.method !== "view_page"
    || !Number.isSafeInteger(command.pageRequestId)
    || typeof command.pageRequestId !== "number" || command.pageRequestId < 1
    || (command.direction !== "older" && command.direction !== "newer"))
    return fail("view_submit", "invalid_argument", "Malformed canonical View Page command")
  return { requestId, command: {
    method: "view_page",
    conversationId: id("view_submit", "conversationId", command.conversationId),
    viewId: id("view_submit", "viewId", command.viewId),
    pageRequestId: command.pageRequestId,
    direction: command.direction,
  } }
}
function normalizePrincipal(principal: unknown): ServerPrincipal {
  const input = object(principal)
  exactFields(input, ["userId", "clientId"], "principal")
  return {
    userId: id("principal", "userId", input.userId),
    clientId: id("principal", "clientId", input.clientId),
  }
}

/**
 * Server-only composition, NOT a public authentication interface.
 *
 * An external loopback ingress must first verify a trusted bearer and then
 * derive the principal from server-owned configuration. Never deserialize a
 * userId/clientId from the submitted command to establish authorization.
 *
 * Durable app outbox entries can be inspected after reopen, but in-memory
 * scheduler tasks/correlations cannot be resurrected safely. No hidden replay.
 */
export function openServerApp(options: ServerAppOptions) {
  if (!options || typeof options !== "object")
    return fail("open", "invalid_argument", "Trusted server app config is required")
  if (typeof options.dbFile !== "string" || !isAbsolute(options.dbFile))
    return fail("open", "invalid_argument", "SQLite journal requires a trusted absolute path")
  const epoch = id("open", "streamEpoch", options.streamEpoch)
  if (!Array.isArray(options.backends) || options.backends.length === 0
    || !Array.isArray(options.users) || options.users.length !== 1)
    return fail("open", "tenant_isolation_unavailable",
      "V0 requires exactly one configured user until backend DB tenant isolation exists")
  if (options.applyClientEvent !== undefined && typeof options.applyClientEvent !== "function")
    return fail("open", "invalid_argument", "Invalid event consumer")
  if (options.sendEvidence !== undefined && typeof options.sendEvidence !== "function")
    return fail("open", "invalid_argument", "Invalid Backend send evidence port")
  if (options.draftEvidence !== undefined && typeof options.draftEvidence !== "function")
    return fail("open", "invalid_argument", "Invalid Backend draft evidence port")
  if (options.confirmEvidence !== undefined && typeof options.confirmEvidence !== "function")
    return fail("open", "invalid_argument", "Invalid Native confirmation evidence port")
  if (options.viewTransport !== undefined
    && typeof options.authorizeViewPage !== "function")
    return fail("open", "invalid_argument", "View command transport requires a trusted lease owner")
  if (options.applyClientViewReceipt !== undefined
    && typeof options.applyClientViewReceipt !== "function")
    return fail("open", "invalid_argument", "Invalid View receipt consumer")
  if (options.viewTransport === undefined && options.authorizeViewPage !== undefined)
    return fail("open", "invalid_argument", "View lease authorizer requires the shared View transport")

  const backendPorts = new Map<string, BackendPort>()
  for (const config of options.backends) {
    const backendId = id("open", "backendId", config?.backendId)
    if (backendPorts.has(backendId))
      return fail("open", "duplicate_identity", "Duplicate backend ID in trusted config")
    // Construct from trusted server config only. The adapter verifies
    // loopback + the Chat Workspace's 48-character bearer URL path.
    backendPorts.set(backendId, createChatWorkspaceHttpBackendPort({
      apiUrl: config.apiUrl, timeoutMs: config.timeoutMs,
      ownerToken: config.ownerToken,
    }))
  }
  const users = new Map<string, { clients: Set<string>; conversations: Map<string, string> }>()
  const owners = new Map<string, string>()
  for (const config of options.users) {
    const userId = id("open", "userId", config?.userId)
    if (users.has(userId)) return fail("open", "duplicate_identity", "Duplicate user ID")
    if (!Array.isArray(config.clientIds) || config.clientIds.length === 0
      || !Array.isArray(config.conversations) || config.conversations.length === 0)
      return fail("open", "invalid_argument", "User must have clients and conversations")
    const clients = new Set<string>()
    for (const current of config.clientIds) {
      const clientId = id("open", "clientId", current)
      if (clients.has(clientId)) return fail("open", "duplicate_identity", "Duplicate client ID")
      clients.add(clientId)
    }
    const conversations = new Map<string, string>()
    for (const conversation of config.conversations) {
      const conversationId = id("open", "conversationId", conversation?.conversationId)
      const backendId = id("open", "backendId", conversation?.backendId)
      if (!backendPorts.has(backendId))
        return fail("open", "invalid_argument", "Conversation references an unknown backend")
      if (conversations.has(conversationId))
        return fail("open", "duplicate_identity", "Conversation is assigned more than once")
      conversations.set(conversationId, backendId)
      owners.set(identityKey(userId, conversationId), backendId)
    }
    users.set(userId, { clients, conversations })
  }

  function routeFor(principalInput: unknown, conversationId: string,
    method: ClientCommand["method"]): GatewayRoute {
    const principal = normalizePrincipal(principalInput)
    const user = users.get(principal.userId)
    if (!user || !user.clients.has(principal.clientId))
      return fail("authorize", "permission_denied", "Unknown server-authorized principal")
    const backendId = user.conversations.get(conversationId)
    if (!backendId)
      return fail("authorize", "permission_denied", "Conversation is not owned by this user")
    return { userId: principal.userId, conversationId, clientId: principal.clientId,
      backendId, streamEpoch: epoch, priorityLane: laneFor(method) }
  }
  function backendFor(input: { userId: string; conversationId: string }): BackendPort {
    const backendId = owners.get(identityKey(input.userId, input.conversationId))
    const port = backendId && backendPorts.get(backendId)
    if (!port) return fail("backend", "permission_denied", "Unknown configured backend owner")
    return port
  }
  const backend: BackendPort = {
    editDraft: input => backendFor(input).editDraft(input),
    pause: input => backendFor(input).pause(input),
    cancel: input => backendFor(input).cancel(input),
    queueDraft: input => {
      const port = backendFor(input)
      if (!port.queueDraft)
        return fail("backend", "unsupported_operation", "Draft queue backend port is unavailable")
      return port.queueDraft(input)
    },
    removeDraft: input => {
      const port = backendFor(input)
      if (!port.removeDraft)
        return fail("backend", "unsupported_operation", "Draft removal backend port is unavailable")
      return port.removeDraft(input)
    },
    confirmDraft: input => {
      const port = backendFor(input)
      if (!port.confirmDraft)
        return fail("backend", "unsupported_operation",
          "Draft confirmation Backend port is unavailable")
      return port.confirmDraft(input)
    },
    send: input => {
      const port = backendFor(input)
      if (!port.send)
        return fail("backend", "unsupported_operation", "Send backend port is unavailable")
      return port.send(input)
    },
  }
  const transport = openGatewayTransport({
    dbFile: options.dbFile, backend,
    classifyBackendFailure: classifyChatWorkspaceHttpFailure,
  })
  // The native Backend's RAM Send-ID map is backend-wide, not scoped to a
  // Client requestId or conversation. This second SQLite journal fences the
  // actual Send ID permanently, including across backend process restarts.
  //
  // Migration rule: older Gateway databases already contain admitted Send
  // envelopes without this index. Build the fence from their IMMUTABLE
  // app_to_gateway P3 outbox before enabling any new admissions. A conflicting
  // historical binding must fail startup; never discard/replay a Send.
  const sendIds = (() => {
    let ledger: ReturnType<typeof openSendIdLedger> | null = null
    try {
      ledger = openSendIdLedger(options.dbFile + ".send-ids.sqlite")
      for (const [userId, user] of users) {
        for (const clientId of user.clients) {
          for (const [conversationId, backendId] of user.conversations) {
            const route = routeFor({ userId, clientId }, conversationId, "send")
            let after = "0"
            for (;;) {
              const page = transport.replayOutgoing(route, "app_to_gateway", after, 512)
              for (const packet of page.events) {
                const command = normalizeCommand(packet.body)
                if (command.method !== "send" || command.conversationId !== conversationId)
                  return fail("open", "invalid_journal", "Unexpected entry in Send priority lane")
                ledger.claim({ backendId, userId, clientId, conversationId,
                  requestId: packet.messageId, sendId: command.input.id,
                  sendInput: command.input })
              }
              if (!page.hasMore) break
              const last = page.events.at(-1)
              if (!last || last.sequence === after)
                return fail("open", "invalid_journal", "Send replay did not advance")
              after = last.sequence
            }
          }
        }
      }
      return ledger
    } catch (cause) {
      try { ledger?.close() }
      finally { transport.close() }
      throw cause
    }
  })()
  // Draft IDs are native RAM-owned, but a second client or outer request
  // must not reassign one after Backend restart. Rebuild from immutable
  // historical P1 queues *before* admitting a new Draft. Other P1
  // commands (edit/remove) do not themselves allocate a Draft identity.
  const draftIds = (() => {
    let ledger: ReturnType<typeof openDraftIdLedger> | null = null
    try {
      ledger = openDraftIdLedger(options.dbFile + ".draft-ids.sqlite")
      const historicalConfirms: {
        backendId: string; conversationId: string; draftId: string;
        userId: string; clientId: string; requestId: string
      }[] = []
      for (const [userId, user] of users) {
        for (const clientId of user.clients) {
          for (const [conversationId, backendId] of user.conversations) {
            const route = routeFor({ userId, clientId }, conversationId, "queue_draft")
            let after = "0"
            for (;;) {
              const page = transport.replayOutgoing(route, "app_to_gateway", after, 512)
              for (const packet of page.events) {
                const command = normalizeCommand(packet.body)
                if (command.conversationId !== conversationId
                  || (command.method !== "queue_draft"
                    && command.method !== "edit_draft"
                    && command.method !== "remove_draft"
                    && command.method !== "confirm_draft"))
                  return fail("open", "invalid_journal",
                    "Unexpected request in historical intervention lane")
                if (command.method === "queue_draft") {
                  ledger.claim({ backendId, userId, clientId, conversationId,
                    requestId: packet.messageId, draftId: command.input.id,
                    draftInput: command.input })
                } else if (command.method === "confirm_draft") {
                  historicalConfirms.push({ backendId, userId, clientId, conversationId,
                    requestId: packet.messageId, draftId: command.draftId })
                }
              }
              if (!page.hasMore) break
              const last = page.events.at(-1)
              if (!last || last.sequence === after)
                return fail("open", "invalid_journal", "Draft replay did not advance")
              after = last.sequence
            }
          }
        }
      }
      // Queue may have originated from another authorized device; finish
      // every queue backfill before reserving historical confirmations.
      for (const claim of historicalConfirms) ledger.claimConfirmation(claim)
      return ledger
    } catch (cause) {
      try { ledger?.close() }
      finally {
        try { sendIds.close() }
        finally { transport.close() }
      }
      throw cause
    }
  })()
  const runtime = openPriorityGatewayRuntime({
    transport,
    ...(options.viewTransport ? { viewTransport: options.viewTransport,
      applyClientViewReceipt: (route: GatewayRoute, receipt: ViewPageTransportReceipt) => {
        if (!options.applyClientViewReceipt)
          return fail("apply_view_receipt", "receipt_consumer_unwired",
            "Actual device receipt consumer required before View delivery settlement")
        return options.applyClientViewReceipt({ userId: route.userId, clientId: route.clientId },
          receipt)
      },
    } : {}),
    applyClientEvent: (route, event) => {
      if (!options.applyClientEvent)
        return fail("apply_event", "event_consumer_unwired",
          "Real client event consumer is required before event settlement")
      return options.applyClientEvent({ userId: route.userId, clientId: route.clientId }, event)
    },
  })
  // A bare HTTP receipt ID is meaningful only for commands admitted by this
  // process for that authenticated principal. Persistent read-only recovery
  // uses the explicit conversationId+method scope instead.
  const locallyAdmitted = new Map<string, ServerReceiptRequest>()
  function localReceiptKey(principal: ServerPrincipal, requestId: string) {
    return JSON.stringify([principal.userId, principal.clientId, requestId])
  }

  function read(principal: unknown, request: unknown) {
    const owner = normalizePrincipal(principal)
    const input = typeof request === "string"
      ? locallyAdmitted.get(localReceiptKey(owner, id("receipt", "requestId", request)))
        ?? fail("receipt", "permission_denied", "Receipt ID is not locally admitted")
      : object(request)
    exactFields(input, ["requestId", "conversationId", "method"], "receipt")
    const requestId = id("receipt", "requestId", input.requestId)
    const conversationId = id("receipt", "conversationId", input.conversationId)
    if (input.method !== "edit_draft" && input.method !== "queue_draft"
      && input.method !== "remove_draft" && input.method !== "confirm_draft"
      && input.method !== "pause"
      && input.method !== "cancel" && input.method !== "send")
      return fail("receipt", "unsupported_operation", "Unsupported receipt method")
    const route = routeFor(owner, conversationId, input.method)
    const outbound = transport.outgoingReceipt(route, "app_to_gateway", requestId)
    if (!outbound) return null
    const body = outbound.body
    if (!body || typeof body !== "object" || Array.isArray(body)
      || (body as Record<string, unknown>).method !== input.method
      || (body as Record<string, unknown>).conversationId !== conversationId)
      return fail("receipt", "scope_mismatch", "Receipt body does not match trusted route")
    const appIncoming = transport.incomingReceipt(route, "app_to_gateway", requestId)
    let backendRequestId: string | null = null
    let backendOutbox = null
    let backendIncoming = null
    if (appIncoming?.state === "applied" && appIncoming.resultJson) {
      const result = JSON.parse(appIncoming.resultJson) as Record<string, unknown>
      if (result.status !== "forwarded" || typeof result.requestId !== "string")
        return fail("receipt", "invalid_state", "Forward receipt has no backend request identity")
      backendRequestId = result.requestId
      backendOutbox = transport.outgoingReceipt(route, "gateway_to_backend", backendRequestId)
      backendIncoming = transport.incomingReceipt(route, "gateway_to_backend", backendRequestId)
    }
    return {
      requestId,
      appOutbox: outbound,
      appIncoming,
      backendRequestId,
      backendOutbox,
      backendIncoming,
    }
  }

  /** Native queue ACK must be durable and match the original Draft identity.
   * HTTP 202 or a client-side P1 outbox is NOT sufficient to confirm it. */
  function requireNativeDraftQueue(route: GatewayRoute, draftId: string): void {
    const claim = draftIds.lookup({
      backendId: route.backendId, conversationId: route.conversationId, draftId,
    })
    if (!claim || claim.userId !== route.userId)
      return fail("confirm_draft", "draft_not_owned",
        "The Draft ID is not reserved for this authorized conversation")
    const original = read({ userId: claim.userId, clientId: claim.clientId }, {
      requestId: claim.requestId, conversationId: route.conversationId,
      method: "queue_draft",
    })
    if (!original || original.backendIncoming?.state !== "applied"
      || !original.backendIncoming.resultJson
      || !original.backendOutbox || !original.backendRequestId)
      return fail("confirm_draft", "queue_not_confirmed",
        "Native Draft queue receipt is not applied; confirmation cannot be admitted")
    const queued = normalizeCommand(original.appOutbox.body)
    if (queued.method !== "queue_draft" || queued.input.id !== draftId
      || queued.conversationId !== route.conversationId)
      return fail("confirm_draft", "scope_mismatch",
        "Native queue receipt belongs to another Draft")
    const native = object(original.backendOutbox.body)
    exactFields(native, ["method", "conversationId", "input", "requestId"], "confirm_draft")
    const nativeInput = object(native.input)
    exactFields(nativeInput, ["id", "conversationId", "text"], "confirm_draft")
    if (native.method !== "queue_draft" || native.requestId !== original.backendRequestId
      || native.conversationId !== route.conversationId
      || nativeInput.id !== draftId || nativeInput.text !== queued.input.text
      || nativeInput.conversationId !== route.conversationId)
      return fail("confirm_draft", "scope_mismatch",
        "Backend queue outbox differs from original Draft")
    let receipt: Record<string, unknown>
    try { receipt = JSON.parse(original.backendIncoming.resultJson) as Record<string, unknown> }
    catch { return fail("confirm_draft", "invalid_receipt", "Corrupted native queue receipt") }
    if (Object.keys(receipt).length !== 5
      || receipt.status !== "queued" || receipt.type !== "intervention"
      || receipt.id !== draftId || receipt.conversationId !== route.conversationId
      || receipt.text !== queued.input.text)
      return fail("confirm_draft", "invalid_receipt",
        "Draft queue receipt did not prove the exact native Draft identity")
  }

  return {
    /** Server-derived immutable P3 View route. Admission/dispatch must still
     * use the shared priority scheduler before this route can perform Page. */
    viewRoute(principal: ServerPrincipal, conversationId: string): VerifiedViewRoute {
      const route = routeFor(principal, id("view_route", "conversationId", conversationId), "send")
      return { ...route, priorityLane: "start" }
    },
    /** Trusted in-process admission. Never reachable through /v1/commands.
     * Both Session Stop and View Page are handled by one runtime.dispatchOne.
     * An existing durable ID is read-only and may never be re-enqueued. */
    submitViewPage(principal: ServerPrincipal, request: ServerViewPageRequest) {
      if (!options.viewTransport || !options.authorizeViewPage)
        return fail("view_submit", "unavailable", "View command path is not configured")
      const input = normalizeViewPageRequest(request)
      const route = routeFor(principal, input.command.conversationId, "send")
      const owner = options.authorizeViewPage(
        { userId: route.userId, clientId: route.clientId },
        { conversationId: input.command.conversationId, viewId: input.command.viewId })
      if (!owner || owner.backendId !== route.backendId)
        return fail("view_submit", "permission_denied", "View's Backend differs from Server route")
      const previous = runtime.viewOutgoingReceipt(route, "app_to_gateway", input.requestId)
      if (previous) {
        if (JSON.stringify(normalizeViewPageRequest({ requestId: input.requestId,
          command: previous.body }).command) !== JSON.stringify(input.command))
          return fail("view_submit", "duplicate_identity", "View request ID is bound to another Page")
        return { status: "existing" as const, requestId: input.requestId,
          sequence: previous.sequence, streamId: previous.streamId,
          streamEpoch: previous.streamEpoch, priority: "P3" as const }
      }
      if (owner.lifecycle !== "opened")
        return fail("view_submit", "view_unavailable", "Only an opened View may admit a new Page")
      const reference = runtime.submitClientViewPage(route, input.requestId, input.command)
      return { status: "queued" as const, requestId: input.requestId,
        sequence: reference.sequence, streamId: reference.streamId,
        streamEpoch: reference.streamEpoch, priority: reference.priority }
    },
    /** Admits one request, not a backend ACK or final Session outcome. */
    submit(principal: ServerPrincipal, request: ServerSubmitRequest) {
      const input = normalizeRequest(request)
      const route = routeFor(principal, input.command.conversationId, input.command.method)
      const previous = transport.outgoingReceipt(route, "app_to_gateway", input.requestId)
      if (previous) {
        // The journal canonicalizes object keys for hashing. Rebuild both
        // sides in one declared field order rather than comparing raw JSON
        // insertion order or trusting message ID alone.
        if (JSON.stringify(normalizeCommand(previous.body)) !== JSON.stringify(input.command))
          return fail("submit", "duplicate_identity", "Request ID was used for another command")
        // Durable duplicate: even after reopen it must NEVER reenter the
        // in-memory scheduler and repeat a backend side effect.
        const admitted = {
          requestId: input.requestId, conversationId: input.command.conversationId,
          method: input.command.method,
        }
        locallyAdmitted.set(localReceiptKey(principal, input.requestId), admitted)
        return { status: "existing" as const, requestId: input.requestId,
          sequence: previous.sequence, streamId: previous.streamId,
          streamEpoch: previous.streamEpoch,
          priority: rankFor(route.priorityLane!) }
      }
      if (input.command.method === "send") {
        const claim = sendIds.claim({
          backendId: route.backendId, userId: route.userId, clientId: route.clientId,
          conversationId: route.conversationId, requestId: input.requestId,
          sendId: input.command.input.id, sendInput: input.command.input,
        })
        // A process can crash between writing the Send-ID claim and writing
        // the Gateway request outbox (two independent SQLite databases).
        // Even if the SAME ID is resubmitted, never assume it was not sent.
        // It needs an authoritative read-only backend evidence check.
        if (claim.status === "existing")
          return fail("submit", "send_id_unresolved",
            "Send ID was already reserved without this Gateway request receipt")
      }
      if (input.command.method === "queue_draft") {
        const claim = draftIds.claim({
          backendId: route.backendId, userId: route.userId, clientId: route.clientId,
          conversationId: route.conversationId, requestId: input.requestId,
          draftId: input.command.input.id, draftInput: input.command.input,
        })
        // The irreversible Draft ID reservation and Gateway outbox use
        // separate SQLite databases. A crash after the first commit must
        // never cause automatic requeue, even with the same requestId.
        if (claim.status === "existing")
          return fail("submit", "draft_id_unresolved",
            "Draft ID is already reserved without this Gateway request receipt")
      }
      if (input.command.method === "confirm_draft") {
        requireNativeDraftQueue(route, input.command.draftId)
        const reserved = draftIds.claimConfirmation({
          backendId: route.backendId, userId: route.userId, clientId: route.clientId,
          conversationId: route.conversationId, requestId: input.requestId,
          draftId: input.command.draftId,
        })
        // Reservation and the Gateway journal are separate WAL databases:
        // an orphan confirmation is permanently blocked, not auto replayed.
        if (reserved.status === "existing")
          return fail("submit", "confirm_id_unresolved",
            "Confirmation was previously reserved without this Gateway outbox receipt")
      }
      const reference = runtime.submitClientCommand(route, input.requestId, input.command)
      locallyAdmitted.set(localReceiptKey(principal, input.requestId), {
        requestId: input.requestId, conversationId: input.command.conversationId,
        method: input.command.method,
      })
      return { status: "queued" as const, requestId: input.requestId,
        sequence: reference.sequence, streamId: reference.streamId,
        streamEpoch: reference.streamEpoch, priority: reference.priority }
    },
    /** Deliberate, caller-owned scheduling; no hidden Session auto-retry. */
    dispatchOne(direction?: HopDirection) { return runtime.dispatchOne(direction) },
    /** Read-only, scoped to exact principal+conversation+command+stream. */
    readReceipt(principal: ServerPrincipal, request: ServerReceiptRequest | string) {
      return read(principal, request)
    },
    /**
     * An authenticated, read-only view of *positive* Backend event evidence.
     * Never settle an unresolved Send or infer it was not run from absent proof.
     * A Send started outside this Gateway's durable ledger is not authoritative
     * proof for the authenticated client.
     */
    readSendEvidence(principal: ServerPrincipal, query: {
      conversationId: string; sendId: string
    }) {
      const conversationId = id("send_evidence", "conversationId", query?.conversationId)
      const sendId = id("send_evidence", "sendId", query?.sendId)
      const route = routeFor(principal, conversationId, "send")
      const claim = sendIds.lookup({ backendId: route.backendId, sendId })
      if (!claim || claim.userId !== route.userId || claim.conversationId !== conversationId)
        return null
      const evidence = options.sendEvidence?.({
        backendId: route.backendId, conversationId, sendId,
      }) ?? { state: "unknown" as const }
      // An absent source event says nothing about whether native work began.
      // In particular, "unknown" MUST NEVER release or recycle a Send ID.
      const positives = [
        ...(evidence.activity ? [{ kind: "activity" as const,
          status: evidence.activity.status, sourceEpoch: evidence.activity.sourceEpoch,
          sourceSequence: evidence.activity.sourceSequence,
          bodyHash: evidence.activity.bodyHash }] : []),
        ...(evidence.persisted ? [{ kind: "send_persisted" as const,
          throughPosition: evidence.persisted.throughPosition,
          sourceEpoch: evidence.persisted.sourceEpoch,
          sourceSequence: evidence.persisted.sourceSequence,
          bodyHash: evidence.persisted.bodyHash }] : []),
      ].sort((a, b) => BigInt(a.sourceSequence) < BigInt(b.sourceSequence) ? -1 :
        BigInt(a.sourceSequence) > BigInt(b.sourceSequence) ? 1 : 0)
      const stored = sendIds.lookupEvidence({ backendId: route.backendId, sendId })
      let last = stored.length ? BigInt(stored[stored.length - 1]!.sourceSequence) : 0n
      for (const proof of positives) {
        const current = BigInt(proof.sourceSequence)
        if (current <= last) continue
        sendIds.recordEvidence({ ...proof, backendId: route.backendId, sendId,
          conversationId })
        last = current
      }
      return { conversationId, sendId, reserved: true as const,
        evidence, recordedProofCount: sendIds.lookupEvidence({
          backendId: route.backendId, sendId,
        }).length }
    },
    /** Reads only native inclusion proof and only for an authorized Draft ID. */
    readDraftEvidence(principal: ServerPrincipal, query: {
      conversationId: string; draftId: string
    }) {
      const conversationId = id("draft_evidence", "conversationId", query?.conversationId)
      const draftId = checkedDraftId("draft_evidence", query?.draftId)
      const route = routeFor(principal, conversationId, "queue_draft")
      const claim = draftIds.lookup({ backendId: route.backendId, conversationId, draftId })
      if (!claim || claim.userId !== route.userId) return null
      const found = options.draftEvidence?.({ backendId: route.backendId,
        conversationId, draftId }) ?? { state: "unknown" as const }
      const evidence = found.state === "confirmed" && found.confirmed
        ? { state: "confirmed" as const, confirmed: {
          sourceEpoch: found.confirmed.sourceEpoch,
          sourceId: found.confirmed.sourceId,
          sourceSequence: found.confirmed.sourceSequence,
          messageId: found.confirmed.messageId,
          bodyHash: found.confirmed.bodyHash,
        } }
        : { state: "unknown" as const }

      // A Native event may prove that THIS internal Backend request was
      // included. It cannot be attributed to the original client merely by
      // Draft ID: map through immutable app_to_gateway forwarding proof.
      let confirmation: { state: "unknown" | "confirmed"; confirmed?: {
        sourceEpoch: string; sourceId: string; sourceSequence: string;
        messageId: string; bodyHash: string; sendId: string; nativeTurnId: string
      } } = { state: "unknown" }
      const confirmClaim = draftIds.lookupConfirmation({
        backendId: route.backendId, conversationId, draftId,
      })
      if (confirmClaim?.userId === route.userId) {
        const scope = { requestId: confirmClaim.requestId,
          conversationId, method: "confirm_draft" as const }
        const linked = read({ userId: confirmClaim.userId,
          clientId: confirmClaim.clientId }, scope)
        const original = linked?.appOutbox?.body
        const downstreamBody = linked?.backendOutbox?.body
        const body = downstreamBody && typeof downstreamBody === "object"
          && !Array.isArray(downstreamBody)
          ? downstreamBody as Record<string, unknown> : null
        if (linked?.backendRequestId
          && original && typeof original === "object" && !Array.isArray(original)
          && (original as Record<string, unknown>).method === "confirm_draft"
          && (original as Record<string, unknown>).draftId === draftId
          && body?.method === "confirm_draft" && body.draftId === draftId
          && body.requestId === linked.backendRequestId
          && body.conversationId === conversationId
          && Object.keys(body).length === 4) {
          const native = options.confirmEvidence?.({
            backendId: route.backendId, conversationId, draftId,
            confirmRequestId: linked.backendRequestId,
          }) ?? { state: "unknown" as const }
          if (native.state === "confirmed" && native.confirmed) {
            const source = native.confirmed
            confirmation = { state: "confirmed", confirmed: {
              sourceEpoch: source.sourceEpoch, sourceId: source.sourceId,
              sourceSequence: source.sourceSequence, messageId: source.messageId,
              bodyHash: source.bodyHash, sendId: source.sendId,
              nativeTurnId: source.nativeTurnId,
            } }
          }
        }
      }
      return { conversationId, draftId, reserved: true as const,
        evidence, confirmation }
    },
    stats() { return runtime.stats() },
    /** Fail-closed when unresolved priority handoffs remain. */
    close() {
      try { runtime.close() }
      finally {
        try { sendIds.close() }
        finally { draftIds.close() }
      }
    },
  }
}
