import { createHash } from "node:crypto"
import { openSequenceJournal } from "@hh/sequence-journal"
import type { IncomingReceipt, JournalDirection, JournalEnvelope, JournalScope } from "@hh/sequence-journal"
import { canonicalJson } from "@hh/sequence-replay"
import type { JsonValue } from "@hh/sequence-replay"
import type { GatewayRoute, HopEnvelope, HopProgress } from "./contracts.js"

/**
 * Isolated four-hop protocol proof. NOT a priority scheduler or production
 * HTTP endpoint. Route priorityLane='start' is P3 policy only: the owning
 * Server must never dispatch this path ahead of P0/P1/P2 operations.
 */
export type ViewPageCommand = Readonly<{
  method: "view_page"
  conversationId: string
  viewId: string
  pageRequestId: number
  direction: "older" | "newer"
}>

export type VerifiedViewRoute = GatewayRoute & Readonly<{ priorityLane: "start" }>

export type ViewPageBackendRequest = Readonly<{
  userId: string
  backendId: string
  clientId: string
  conversationId: string
  viewId: string
  requestId: string
  pageRequestId: number
  direction: "older" | "newer"
}>

/**
 * Injected and owned by authenticated Server composition. The Server must
 * enforce the View ledger beginPage/finishPage fence and verify the exact
 * Native page result; Gateway deliberately has no native API or pager.
 */
export type ViewPageBackendPort = (request: ViewPageBackendRequest) => Promise<Readonly<{
  status: "applied"
  viewId: string
  pageRequestId: number
  direction: "older" | "newer"
}>>

/** Transport-only receipt; NOT a Native render event or page mutation. */
export type ViewPageTransportReceipt = Readonly<{
  type: "view_page_receipt"
  requestId: string
  conversationId: string
  clientId: string
  viewId: string
  pageRequestId: number
  direction: "older" | "newer"
}>

type BackendPageCommand = ViewPageCommand & Readonly<{
  clientId: string
  clientMessageId: string
  requestId: string
}>

export class ViewCommandFault extends Error {
  readonly source = "harness_gateway"
  readonly data: readonly unknown[] = []
  readonly causes: readonly unknown[]
  constructor(readonly operation: string, readonly type: string,
    message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "ViewCommandFault"
    this.causes = cause === undefined ? [] : [cause]
  }
}

function fail(operation: string, type: string, message: string): never {
  throw new ViewCommandFault(operation, type, message)
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function exact(value: unknown, fields: readonly string[], operation: string): Record<string, unknown> {
  if (!isObject(value) || Reflect.ownKeys(value).length !== fields.length
    || fields.some(field => !Object.hasOwn(value, field)
      || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, field) ?? {}, "value")))
    return fail(operation, "invalid_argument", "Unexpected, missing or accessor field")
  return value
}

function utf16(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++i)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function identifier(value: unknown, operation: string, name: string, max = 256): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")
    || !utf16(value) || Buffer.byteLength(value, "utf8") > max)
    return fail(operation, "invalid_argument", `${name} must be valid nonempty UTF-8 <=${max} bytes`)
  return value
}

function number(value: unknown, operation: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    return fail(operation, "invalid_argument", "pageRequestId must be a positive safe integer")
  return value
}

function direction(value: unknown, operation: string): "older" | "newer" {
  if (value !== "older" && value !== "newer")
    return fail(operation, "invalid_argument", "Page direction must be older/newer")
  return value
}

function trustedRoute(input: GatewayRoute): VerifiedViewRoute {
  const row = exact(input, ["userId", "clientId", "conversationId", "backendId",
    "streamEpoch", "priorityLane"], "route")
  if (row.priorityLane !== "start")
    return fail("route", "scope_mismatch",
      "View transport is restricted to a trusted P3 route, never P0/P1/P2")
  return {
    userId: identifier(row.userId, "route", "userId"),
    clientId: identifier(row.clientId, "route", "clientId"),
    conversationId: identifier(row.conversationId, "route", "conversationId"),
    backendId: identifier(row.backendId, "route", "backendId"),
    streamEpoch: identifier(row.streamEpoch, "route", "streamEpoch"),
    priorityLane: "start",
  }
}

function digest(text: string): string {
  return "sha256:" + createHash("sha256").update(text, "utf8").digest("hex")
}

/** Unlike command streams, all four View streams are per-device. */
function scope(route: VerifiedViewRoute, hop: JournalDirection): JournalScope {
  const identity = ["view_page/v1", route.userId, route.backendId,
    route.conversationId, route.clientId, route.priorityLane]
  return { direction: hop, streamId: "view:" + digest(canonicalJson(identity)).slice(7),
    streamEpoch: route.streamEpoch }
}

function fromJournal(packet: JournalEnvelope): HopEnvelope {
  return { streamId: packet.streamId, streamEpoch: packet.streamEpoch,
    sequence: packet.sequence, messageId: packet.messageId,
    bodyHash: packet.bodyHash, body: JSON.parse(packet.bodyJson) as JsonValue }
}

function checkedEnvelope(source: JournalScope, packet: HopEnvelope): JournalEnvelope {
  const input = exact(packet, ["streamId", "streamEpoch", "sequence", "messageId",
    "bodyHash", "body"], "receive")
  if (input.streamId !== source.streamId || input.streamEpoch !== source.streamEpoch)
    return fail("receive", "scope_mismatch", "Envelope is from another device/epoch/hop")
  const messageId = identifier(input.messageId, "receive", "messageId")
  const bodyJson = canonicalJson(input.body)
  const bodyHash = digest(bodyJson)
  if (input.bodyHash !== bodyHash)
    return fail("receive", "body_mismatch", "Envelope SHA-256 differs from its body")
  return { ...source, sequence: input.sequence as string,
    messageId, bodyJson, bodyHash }
}

function clientCommand(value: unknown, route: VerifiedViewRoute): ViewPageCommand {
  const raw = exact(value, ["method", "conversationId", "viewId",
    "pageRequestId", "direction"], "command")
  if (raw.method !== "view_page" || raw.conversationId !== route.conversationId)
    return fail("command", "scope_mismatch", "Page must address the authenticated View conversation")
  return { method: "view_page", conversationId: route.conversationId,
    viewId: identifier(raw.viewId, "command", "viewId"),
    pageRequestId: number(raw.pageRequestId, "command"),
    direction: direction(raw.direction, "command") }
}

function backendCommand(value: unknown, route: VerifiedViewRoute): BackendPageCommand {
  const raw = exact(value, ["method", "conversationId", "viewId",
    "pageRequestId", "direction", "clientId", "clientMessageId", "requestId"], "backend_command")
  if (raw.clientId !== route.clientId)
    return fail("backend_command", "scope_mismatch", "Native View request differs from device owner")
  const normalized = clientCommand({ method: raw.method, conversationId: raw.conversationId,
    viewId: raw.viewId, pageRequestId: raw.pageRequestId, direction: raw.direction }, route)
  return { ...normalized, clientId: route.clientId,
    clientMessageId: identifier(raw.clientMessageId, "backend_command", "clientMessageId"),
    requestId: identifier(raw.requestId, "backend_command", "requestId") }
}

function backendReceipt(value: unknown, command: BackendPageCommand) {
  const raw = exact(value, ["status", "viewId", "pageRequestId", "direction"], "backend_receipt")
  if (raw.status !== "applied" || raw.viewId !== command.viewId
    || raw.pageRequestId !== command.pageRequestId || raw.direction !== command.direction)
    return fail("backend_receipt", "backend_proof_mismatch",
      "Injected Server callback did not prove the exact page identity")
  return { status: "applied" as const, viewId: command.viewId,
    pageRequestId: command.pageRequestId, direction: command.direction }
}

function transportReceipt(value: unknown, route: VerifiedViewRoute): ViewPageTransportReceipt {
  const raw = exact(value, ["type", "requestId", "conversationId", "clientId",
    "viewId", "pageRequestId", "direction"], "receipt")
  if (raw.type !== "view_page_receipt" || raw.clientId !== route.clientId
    || raw.conversationId !== route.conversationId)
    return fail("receipt", "scope_mismatch", "Page receipt has a different device owner")
  return { type: "view_page_receipt",
    requestId: identifier(raw.requestId, "receipt", "requestId"),
    conversationId: route.conversationId, clientId: route.clientId,
    viewId: identifier(raw.viewId, "receipt", "viewId"),
    pageRequestId: number(raw.pageRequestId, "receipt"),
    direction: direction(raw.direction, "receipt") }
}

function forwardedRequestId(route: VerifiedViewRoute, messageId: string): string {
  return "view-request:" + digest(canonicalJson([
    route.userId, route.clientId, route.backendId, route.conversationId,
    route.streamEpoch, messageId,
  ])).slice(7)
}

/**
 * Four-hop View command journal. Not scheduled: external routing MUST defer
 * this isolated P3 protocol behind P0 Stop, P1 Draft and P2 Pause work.
 */
export function openViewCommandTransport(options: Readonly<{
  dbFile: string
  viewPage: ViewPageBackendPort
  maxAhead?: number
  maxStaged?: number
}>) {
  if (!options || typeof options.viewPage !== "function")
    return fail("open", "invalid_argument", "Authenticated Server View callback is required")
  const journal = openSequenceJournal(options.dbFile, {
    maxAhead: options.maxAhead, maxStaged: options.maxStaged,
  })
  const activeScopes = new Set<string>()
  function publish(route: VerifiedViewRoute, hop: JournalDirection,
    messageId: string, body: JsonValue): HopEnvelope {
    return fromJournal(journal.appendOutgoing(scope(route, hop),
      identifier(messageId, "publish", "messageId"), canonicalJson(body)))
  }
  async function consume(route: VerifiedViewRoute, hop: JournalDirection,
    packet: HopEnvelope, apply: (envelope: HopEnvelope) => Promise<JsonValue>): Promise<HopProgress> {
    const stream = scope(route, hop)
    const key = JSON.stringify(stream)
    if (activeScopes.has(key))
      return fail("receive", "concurrent_processing", "View device hop is already being processed")
    const valid = checkedEnvelope(stream, packet)
    const stage = journal.stageIncoming(stream, valid)
    const settled: IncomingReceipt[] = []
    activeScopes.add(key)
    try {
      for (;;) {
        const claimed = journal.claimNextIncoming(stream)
        if (!claimed)
          return { stage: stage.status, cursor: journal.incomingCursor(stream),
            settled, unresolved: null }
        if (claimed.status === "unresolved")
          return { stage: stage.status, cursor: journal.incomingCursor(stream),
            settled, unresolved: claimed.receipt }
        // Persisted processing BEFORE applying any Native-side effect. No
        // catch/retry on callback failure or a lost HTTP ACK.
        const result = await apply(fromJournal(claimed.receipt))
        settled.push(journal.settleIncoming(stream, claimed.receipt.sequence,
          "applied", canonicalJson(result)))
      }
    } finally { activeScopes.delete(key) }
  }
  /** Server-owned hops must consume the exact persisted outgoing envelope. */
  function verifiedOutbox(route: VerifiedViewRoute, hop: JournalDirection,
    packet: HopEnvelope, operation: string): void {
    const sent = journal.outgoingReceipt(scope(route, hop), packet.messageId)
    if (!sent)
      return fail(operation, "missing_backend_proof",
        "View hop has no immutable originating outgoing journal record")
    if (sent.sequence !== packet.sequence || sent.bodyHash !== packet.bodyHash
      || sent.bodyJson !== canonicalJson(packet.body))
      return fail(operation, "body_mismatch",
        "View hop differs from its immutable originating outgoing packet")
  }
  function proof(route: VerifiedViewRoute, requestId: string): ViewPageTransportReceipt {
    const receipt = journal.incomingReceipt(scope(route, "gateway_to_backend"),
      identifier(requestId, "proof", "requestId"))
    if (!receipt || receipt.state !== "applied" || receipt.resultJson === null)
      return fail("proof", "missing_backend_proof",
        "View page has no authoritative applied Server callback receipt")
    const command = backendCommand(JSON.parse(receipt.bodyJson) as unknown, route)
    if (command.requestId !== requestId || receipt.messageId !== requestId)
      return fail("proof", "body_mismatch", "Page request ID differs from stored backend command")
    verifiedOutbox(route, "gateway_to_backend", fromJournal(receipt), "proof")
    verifiedUpstream(route, command, receipt.sequence)
    backendReceipt(JSON.parse(receipt.resultJson) as unknown, command)
    return { type: "view_page_receipt", requestId,
      conversationId: route.conversationId, clientId: route.clientId,
      viewId: command.viewId, pageRequestId: command.pageRequestId,
      direction: command.direction }
  }
  function verifiedUpstream(route: VerifiedViewRoute, command: BackendPageCommand,
    backendSequence: string): void {
    if (command.requestId !== forwardedRequestId(route, command.clientMessageId))
      return fail("backend_dispatch", "body_mismatch",
        "View forwarded request identity differs from immutable device ingress")
    const upstream = journal.incomingReceipt(scope(route, "app_to_gateway"), command.clientMessageId)
    const outbound = journal.outgoingReceipt(scope(route, "gateway_to_backend"), command.requestId)
    if (upstream?.state !== "applied" || !upstream.resultJson || !outbound
      || outbound.sequence !== backendSequence)
      return fail("backend_dispatch", "missing_backend_proof",
        "Backend View page requires applied App ingress and its immutable outbox")
    const client = clientCommand(JSON.parse(upstream.bodyJson) as unknown, route)
    const forwarding = JSON.parse(upstream.resultJson) as unknown
    const forwarded = exact(forwarding, ["status", "requestId", "backendSequence"], "backend_dispatch")
    if (forwarded.status !== "forwarded" || forwarded.requestId !== command.requestId
      || forwarded.backendSequence !== backendSequence
      || client.viewId !== command.viewId || client.pageRequestId !== command.pageRequestId
      || client.direction !== command.direction)
      return fail("backend_dispatch", "backend_proof_mismatch",
        "Forwarded View page diverges from immutable client request")
  }
  function verifiedEvent(route: VerifiedViewRoute, packet: HopEnvelope): ViewPageTransportReceipt {
    const event = transportReceipt(packet.body, route)
    const expected = proof(route, event.requestId)
    if (canonicalJson(expected) !== canonicalJson(event)
      || packet.messageId !== "view-receipt:" + event.requestId)
      return fail("receipt", "backend_proof_mismatch", "Transport receipt diverges from applied backend proof")
    return event
  }
  return {
    publishClientPage(inputRoute: GatewayRoute, messageId: string, command: ViewPageCommand): HopEnvelope {
      const route = trustedRoute(inputRoute)
      const verified = clientCommand(command, route)
      return publish(route, "app_to_gateway", messageId, verified)
    },
    async receiveClientPage(inputRoute: GatewayRoute, packet: HopEnvelope): Promise<HopProgress> {
      const route = trustedRoute(inputRoute)
      checkedEnvelope(scope(route, "app_to_gateway"), packet)
      clientCommand(packet.body, route)
      return consume(route, "app_to_gateway", packet, async envelope => {
        const command = clientCommand(envelope.body, route)
        const requestId = forwardedRequestId(route, envelope.messageId)
        const outbound = publish(route, "gateway_to_backend", requestId,
          { ...command, clientId: route.clientId, clientMessageId: envelope.messageId, requestId })
        return { status: "forwarded", requestId,
          backendSequence: outbound.sequence }
      })
    },
    async receiveBackendPage(inputRoute: GatewayRoute, packet: HopEnvelope): Promise<HopProgress> {
      const route = trustedRoute(inputRoute)
      checkedEnvelope(scope(route, "gateway_to_backend"), packet)
      verifiedOutbox(route, "gateway_to_backend", packet, "backend_dispatch")
      const command = backendCommand(packet.body, route)
      if (command.requestId !== packet.messageId)
        return fail("backend_dispatch", "body_mismatch", "Page requestId differs from immutable envelope")
      verifiedUpstream(route, command, packet.sequence) // Preflight before staging native work.
      return consume(route, "gateway_to_backend", packet, async envelope => {
        verifiedOutbox(route, "gateway_to_backend", envelope, "backend_dispatch")
        const expected = backendCommand(envelope.body, route)
        if (expected.requestId !== envelope.messageId)
          return fail("backend_dispatch", "body_mismatch", "Backend page identity changed")
        verifiedUpstream(route, expected, envelope.sequence)
        const outcome = await options.viewPage({
          userId: route.userId, backendId: route.backendId, clientId: route.clientId,
          conversationId: route.conversationId, viewId: expected.viewId,
          requestId: envelope.messageId, pageRequestId: expected.pageRequestId,
          direction: expected.direction,
        })
        return backendReceipt(outcome, expected)
      })
    },
    /** Derive a read-only transport receipt ONLY from a persisted applied Native callback result. */
    publishVerifiedPageReceipt(inputRoute: GatewayRoute, requestId: string): HopEnvelope {
      const route = trustedRoute(inputRoute)
      const event = proof(route, requestId)
      return publish(route, "backend_to_gateway", "view-receipt:" + requestId, event)
    },
    async receiveBackendReceipt(inputRoute: GatewayRoute, packet: HopEnvelope): Promise<HopProgress> {
      const route = trustedRoute(inputRoute)
      checkedEnvelope(scope(route, "backend_to_gateway"), packet)
      verifiedOutbox(route, "backend_to_gateway", packet, "receive_backend")
      verifiedEvent(route, packet) // Fail before staging unproven/fake receipts.
      return consume(route, "backend_to_gateway", packet, async envelope => {
        verifiedOutbox(route, "backend_to_gateway", envelope, "receive_backend")
        const receipt = verifiedEvent(route, envelope)
        const outbound = publish(route, "gateway_to_app", envelope.messageId, receipt)
        return { status: "relayed", sequence: outbound.sequence }
      })
    },
    async receiveClientReceipt(inputRoute: GatewayRoute, packet: HopEnvelope,
      applyReadOnlyReceipt: (value: ViewPageTransportReceipt) => void | Promise<void>): Promise<HopProgress> {
      const route = trustedRoute(inputRoute)
      checkedEnvelope(scope(route, "gateway_to_app"), packet)
      if (typeof applyReadOnlyReceipt !== "function")
        return fail("receive_client", "invalid_argument", "A read-only receipt consumer is required")
      verifiedOutbox(route, "gateway_to_app", packet, "receive_client")
      verifiedEvent(route, packet)
      const source = journal.incomingReceipt(scope(route, "backend_to_gateway"), packet.messageId)
      const outbox = journal.outgoingReceipt(scope(route, "gateway_to_app"), packet.messageId)
      if (source?.state !== "applied" || !outbox || outbox.bodyHash !== packet.bodyHash)
        return fail("receive_client", "missing_backend_proof",
          "Device transport receipt has no applied upstream relay and outbox proof")
      return consume(route, "gateway_to_app", packet, async envelope => {
        verifiedOutbox(route, "gateway_to_app", envelope, "receive_client")
        const receipt = verifiedEvent(route, envelope)
        await applyReadOnlyReceipt(receipt)
        return { status: "delivered" }
      })
    },
    /** Read-only inspection; retransmission of these packets must never reexecute Native calls. */
    replayOutgoing(inputRoute: GatewayRoute, hop: JournalDirection, afterSequence: string, limit = 64) {
      const route = trustedRoute(inputRoute)
      const result = journal.replayOutgoing(scope(route, hop), afterSequence, limit)
      return { ...result, events: result.events.map(fromJournal) }
    },
    outgoingReceipt(inputRoute: GatewayRoute, hop: JournalDirection, messageId: string) {
      const record = journal.outgoingReceipt(scope(trustedRoute(inputRoute), hop), messageId)
      return record ? fromJournal(record) : null
    },
    incomingReceipt(inputRoute: GatewayRoute, hop: JournalDirection, messageId: string) {
      return journal.incomingReceipt(scope(trustedRoute(inputRoute), hop), messageId)
    },
    incomingCursor(inputRoute: GatewayRoute, hop: JournalDirection): string {
      return journal.incomingCursor(scope(trustedRoute(inputRoute), hop))
    },
    acknowledge(inputRoute: GatewayRoute, hop: JournalDirection,
      receiverId: string, cursor: string) {
      return journal.ackOutgoing(scope(trustedRoute(inputRoute), hop), receiverId, cursor)
    },
    acknowledged(inputRoute: GatewayRoute, hop: JournalDirection, receiverId: string) {
      return journal.outgoingAck(scope(trustedRoute(inputRoute), hop), receiverId)
    },
    close() {
      if (activeScopes.size !== 0)
        return fail("close", "active_receipts", "Cannot close with in-flight receipt")
      journal.close()
    },
  }
}
