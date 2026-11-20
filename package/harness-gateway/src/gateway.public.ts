import { createHash } from "node:crypto"
import { openSequenceJournal } from "@hh/sequence-journal"
import type { IncomingOutcome, IncomingReceipt, JournalDirection, JournalEnvelope, JournalScope } from "@hh/sequence-journal"
import { canonicalJson } from "@hh/sequence-replay"
import type { JsonValue, OrderedEnvelope } from "@hh/sequence-replay"
import type {
  BackendCommand, BackendEvent, BackendFailureClassification, BackendPort,
  BackendResult, ClientCommand, ClientDraftInput, ClientSendInput,
  GatewayRoute, HopDirection, HopProgress,
} from "./contracts.js"

export type {
  BackendCommand, BackendEvent, BackendFailureClassification, BackendHHError, BackendPort,
  BackendResult, ClientCommand, ClientDraftInput, ClientSendInput, ControlResult, EditResult, GatewayRoute,
  HopDirection, HopEnvelope, HopProgress, QueueDraftResult, RemoveDraftResult,
  ConfirmDraftResult, SendResult,
} from "./contracts.js"

/**
 * One durable transport authority. An authenticated transport owner supplies
 * routes, calls incoming methods after delivery and owns network ACKs.
 * This module does not implement HTTP, authentication or an SSE backend.
 */
export class GatewayFault extends Error {
  readonly source = "harness_gateway"
  readonly data: unknown[]
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: string, message: string,
    facts: unknown[] = []) {
    super(message)
    this.name = "GatewayFault"
    this.data = facts
  }
}

function fail(operation: string, type: string, message: string): never {
  throw new GatewayFault(operation, type, message)
}

function identifier(operation: string, value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || value.includes("\0"))
    return fail(operation, "invalid_argument", name + " is invalid")
  return value
}

function routeValidated(route: GatewayRoute): GatewayRoute {
  if (!route || typeof route !== "object")
    return fail("route", "invalid_argument", "Authenticated route is required")
  for (const key of ["userId", "conversationId", "backendId", "clientId", "streamEpoch"] as const)
    identifier("route", route[key], key)
  if (route.priorityLane !== undefined
    && !["stop", "intervention", "pause", "start"].includes(route.priorityLane))
    return fail("route", "invalid_argument", "Unknown trusted priority lane")
  return route
}

function hash(input: string): string {
  return "sha256:" + createHash("sha256").update(input, "utf8").digest("hex")
}

function stream(route: GatewayRoute, direction: JournalDirection): JournalScope {
  routeValidated(route)
  const deviceHop = direction === "app_to_gateway" || direction === "gateway_to_app"
  const identity = deviceHop
    ? [route.userId, route.conversationId, route.backendId, route.clientId,
      route.priorityLane ?? "default"]
    : [route.userId, route.conversationId, route.backendId,
      route.priorityLane ?? "default"]
  return {
    direction,
    streamId: "route:" + hash(JSON.stringify(identity)).slice("sha256:".length),
    streamEpoch: route.streamEpoch,
  }
}

function fromJournal(record: JournalEnvelope): OrderedEnvelope {
  return {
    streamId: record.streamId, streamEpoch: record.streamEpoch,
    sequence: record.sequence, messageId: record.messageId,
    bodyHash: record.bodyHash, body: JSON.parse(record.bodyJson) as JsonValue,
  }
}

function validateEnvelope(scope: JournalScope, packet: OrderedEnvelope): JournalEnvelope {
  if (!packet || typeof packet !== "object")
    return fail("receive", "invalid_argument", "Ordered envelope is required")
  if (packet.streamId !== scope.streamId || packet.streamEpoch !== scope.streamEpoch)
    return fail("receive", "scope_mismatch", "Envelope does not match authenticated route/epoch")
  identifier("receive", packet.messageId, "messageId")
  const bodyJson = canonicalJson(packet.body)
  const bodyHash = hash(bodyJson)
  if (packet.bodyHash !== bodyHash)
    return fail("receive", "body_mismatch", "Wire body differs from its SHA-256 digest")
  return { ...scope, sequence: packet.sequence, messageId: packet.messageId,
    bodyJson, bodyHash }
}

function object(value: JsonValue, operation: string): Record<string, JsonValue> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail(operation, "invalid_argument", "Body must be a JSON object")
  return value as Record<string, JsonValue>
}

function exactFields(value: Record<string, JsonValue>, names: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.length === names.length && keys.every(key => names.includes(key))
}

function sendIdentifier(value: JsonValue, label: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))
    return fail("command", "invalid_argument", label + " must be a bounded Send identifier")
  return value
}

function sendSelection(value: JsonValue, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256
    || value.trim() !== value || [...value].some(character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))
    return fail("command", "invalid_argument", label + " is invalid")
  return value
}

function sendText(value: JsonValue): string {
  if (typeof value !== "string" || value.trim().length === 0
    || value.includes("\0") || Buffer.byteLength(value, "utf8") > 32 * 1024)
    return fail("command", "invalid_argument", "Send text is empty or exceeds 32768 UTF-8 bytes")
  // JSON serialization silently replaces unpaired UTF-16 surrogates. Fail
  // before hashing/persisting so the submitted text is byte-for-byte stable.
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return fail("command", "invalid_argument", "Send text contains an unpaired surrogate")
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return fail("command", "invalid_argument", "Send text contains an unpaired surrogate")
    }
  }
  return value
}

function draftString(value: JsonValue, label: string, maxBytes: number,
  trimNonempty: boolean): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")
    || trimNonempty && !value.trim() || Buffer.byteLength(value, "utf8") > maxBytes)
    return fail("command", "invalid_argument", label + " exceeds its UTF-8 limit or is empty")
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff))
        return fail("command", "invalid_argument", label + " has an unpaired surrogate")
    } else if (unit >= 0xdc00 && unit <= 0xdfff)
      return fail("command", "invalid_argument", label + " has an unpaired surrogate")
  }
  return value
}

function validatedDraftCommand(command: Record<string, JsonValue>, route: GatewayRoute,
  backend: boolean): ClientCommand | BackendCommand {
  const fields = command.method === "queue_draft"
    ? ["method", "conversationId", "input"] : ["method", "conversationId", "draftId"]
  if (!exactFields(command, backend ? [...fields, "requestId"] : fields))
    return fail("command", "invalid_argument", "Draft command has unexpected fields")
  if (command.method === "queue_draft") {
    const input = object(command.input, "command")
    if (!exactFields(input, ["id", "conversationId", "text"])
      || input.conversationId !== route.conversationId)
      return fail("command", "scope_mismatch", "Draft input differs from authenticated owner")
    const checked: ClientDraftInput = {
      id: draftString(input.id, "input.id", 256, false),
      conversationId: route.conversationId,
      text: draftString(input.text, "input.text", 65536, true),
    }
    const normalized = { method: "queue_draft" as const,
      conversationId: route.conversationId, input: checked }
    return backend ? { ...normalized, requestId: command.requestId as string } : normalized
  }
  const draftId = draftString(command.draftId, "draftId", 256, false)
  if (command.method === "confirm_draft") {
    const normalized = { method: "confirm_draft" as const,
      conversationId: route.conversationId, draftId }
    return backend ? { ...normalized, requestId: command.requestId as string } : normalized
  }
  const normalized = { method: "remove_draft" as const,
    conversationId: route.conversationId, draftId }
  return backend ? { ...normalized, requestId: command.requestId as string } : normalized
}

function validatedSend(command: Record<string, JsonValue>, route: GatewayRoute,
  backend: boolean): ClientCommand | BackendCommand {
  if (!exactFields(command, backend
    ? ["method", "conversationId", "input", "requestId"]
    : ["method", "conversationId", "input"]))
    return fail("command", "invalid_argument", "Send contains unexpected root fields")
  const input = object(command.input, "command")
  if (!exactFields(input, ["type", "id", "conversationId", "text", "items"])
    || input.type !== "send" || input.conversationId !== route.conversationId)
    return fail("command", "scope_mismatch", "Send input does not match authenticated route")
  const items = object(input.items, "command")
  if (!exactFields(items, ["model_id", "access"]))
    return fail("command", "invalid_argument", "Send selections must contain exactly model_id/access")
  const checkedInput: ClientSendInput = {
    type: "send", id: sendIdentifier(input.id, "input.id"),
    conversationId: route.conversationId, text: sendText(input.text),
    items: { model_id: sendSelection(items.model_id, "model_id"),
      access: sendSelection(items.access, "access") },
  }
  const sanitized = { method: "send" as const,
    conversationId: route.conversationId, input: checkedInput }
  if (Buffer.byteLength(JSON.stringify(sanitized), "utf8") > 48 * 1024)
    return fail("command", "invalid_argument", "Send JSON payload exceeds 49152 bytes")
  return backend ? { ...sanitized, requestId: command.requestId as string } : sanitized
}

function validatedCommand(value: JsonValue, route: GatewayRoute, backend: true): BackendCommand
function validatedCommand(value: JsonValue, route: GatewayRoute, backend: false): ClientCommand
function validatedCommand(value: JsonValue, route: GatewayRoute,
  backend: boolean): ClientCommand | BackendCommand {
  const command = object(value, "command")
  if (command.conversationId !== route.conversationId)
    return fail("command", "scope_mismatch", "Command conversation differs from authenticated route")
  if (backend) identifier("command", command.requestId, "requestId")
  if (command.method === "send") {
    if (route.priorityLane !== undefined && route.priorityLane !== "start")
      return fail("command", "scope_mismatch", "Send requires trusted start lane")
    return validatedSend(command, route, backend)
  }
  if (command.method === "queue_draft" || command.method === "remove_draft"
    || command.method === "confirm_draft") {
    if (route.priorityLane !== undefined && route.priorityLane !== "intervention")
      return fail("command", "scope_mismatch", "Draft command requires trusted intervention lane")
    return validatedDraftCommand(command, route, backend)
  }
  if (command.method === "edit_draft") {
    identifier("command", command.draftId, "draftId")
    if (typeof command.text !== "string")
      return fail("command", "invalid_argument", "edit_draft text must be a string")
  } else if (command.method === "pause") {
    identifier("command", command.sendId, "sendId")
  } else if (command.method !== "cancel") {
    return fail("command", "invalid_argument", "Unsupported backend command")
  }
  const expectedLane = command.method === "cancel" ? "stop"
    : command.method === "pause" ? "pause" : "intervention"
  if (route.priorityLane !== undefined && route.priorityLane !== expectedLane)
    return fail("command", "scope_mismatch", "Trusted lane conflicts with command priority")
  return command as ClientCommand | BackendCommand
}

function validatedEvent(value: JsonValue): BackendEvent {
  const event = object(value, "event")
  if (event.type === "draft_edited") {
    identifier("event", event.requestId, "requestId")
    identifier("event", event.draftId, "draftId")
    if (typeof event.text !== "string")
      return fail("event", "invalid_argument", "draft_edited text must be a string")
  } else if (event.type === "session_state") {
    if (!["running", "pausing", "paused", "resuming", "finalized"].includes(String(event.state)))
      return fail("event", "invalid_argument", "Unknown backend Session state")
    if (event.requestId !== undefined) identifier("event", event.requestId, "requestId")
    if (event.sendId !== undefined) identifier("event", event.sendId, "sendId")
  } else {
    return fail("event", "invalid_argument", "Unsupported backend event")
  }
  return event as BackendEvent
}

function forwardRequestId(route: GatewayRoute, clientMessageId: string): string {
  return "request:" + hash(JSON.stringify([route.clientId, clientMessageId])).slice(7)
}

function sameBackendScope(left: GatewayRoute, right: GatewayRoute): boolean {
  return left.userId === right.userId && left.conversationId === right.conversationId
    && left.backendId === right.backendId && left.streamEpoch === right.streamEpoch
    && left.priorityLane === right.priorityLane
}

/** Strict structural JSON HHError validation before committing a durable rejection. */
function preserveBackendError(value: unknown): JsonValue {
  const seen = new Set<object>()
  function valid(candidate: unknown, depth: number): boolean {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)
      || depth >= 64 || seen.has(candidate)) return false
    seen.add(candidate)
    const row = candidate as Record<string, unknown>
    const fields = Object.keys(row)
    if (fields.length !== 6
      || !["source", "operation", "type", "message", "data", "causes"]
        .every(field => Object.hasOwn(row, field))
      || !["source", "operation", "type", "message"].every(key => typeof row[key] === "string")
      || !Array.isArray(row.data) || !Array.isArray(row.causes)) return false
    return row.causes.every(nested => valid(nested, depth + 1))
  }
  if (!valid(value, 0))
    return fail("backend_dispatch", "invalid_backend_result",
      "Classified rejection must contain the exact six-field HHError")
  // canonicalJson rejects non-JSON data, accessors, cycles and undefined.
  // Roundtrip persists the complete error and its nested causes as JSON.
  return JSON.parse(canonicalJson(value)) as JsonValue
}

export function openGatewayTransport(options: Readonly<{
  dbFile: string
  backend: BackendPort
  /** Optional trusted classifier. Only proven edit_draft pre-apply rejection is settled. */
  classifyBackendFailure?: (cause: unknown) => BackendFailureClassification
  maxAhead?: number
  maxStaged?: number
}>) {
  if (!options || !options.backend
    || typeof options.backend.editDraft !== "function"
    || typeof options.backend.pause !== "function"
    || typeof options.backend.cancel !== "function")
    return fail("open", "invalid_argument", "An explicit backend command port is required")
  if (options.classifyBackendFailure !== undefined
    && typeof options.classifyBackendFailure !== "function")
    return fail("open", "invalid_argument", "Backend failure classifier must be a function")

  const journal = openSequenceJournal(options.dbFile, {
    maxAhead: options.maxAhead, maxStaged: options.maxStaged,
  })
  const activeScopes = new Set<string>()
  function publish(scope: JournalScope, messageId: string, body: JsonValue): OrderedEnvelope {
    return fromJournal(journal.appendOutgoing(scope, messageId, canonicalJson(body)))
  }

  /** Callers use receipt/replay for ACK loss; this function never retries commands. */
  async function consume(scope: JournalScope, packet: OrderedEnvelope,
    apply: (message: OrderedEnvelope) => Promise<BackendResult>): Promise<HopProgress> {
    const scopeKey = JSON.stringify([scope.direction, scope.streamId, scope.streamEpoch])
    if (activeScopes.has(scopeKey))
      return fail("consume", "concurrent_processing", "This transport stream is already processing")
    const received = validateEnvelope(scope, packet)
    const stage = journal.stageIncoming(scope, received)
    const settled: IncomingReceipt[] = []
    activeScopes.add(scopeKey)
    try {
      for (;;) {
        const next = journal.claimNextIncoming(scope)
        if (next === null)
          return { stage: stage.status, cursor: journal.incomingCursor(scope), settled, unresolved: null }
        if (next.status === "unresolved")
          return { stage: stage.status, cursor: journal.incomingCursor(scope),
            settled, unresolved: next.receipt }
        // A claim is committed as processing BEFORE the side-effect. Throwing
        // leaves it unresolved, so no duplicate invocation follows a crash.
        const outcome = await apply(fromJournal(next.receipt))
        const state: IncomingOutcome = outcome.status
        settled.push(journal.settleIncoming(scope, next.receipt.sequence, state,
          canonicalJson(outcome.result)))
      }
    } finally { activeScopes.delete(scopeKey) }
  }

  function backendEditProof(route: GatewayRoute, event: BackendEvent): void {
    if (event.type !== "draft_edited") return
    const upstream = stream(route, "gateway_to_backend")
    const receipt = journal.incomingReceipt(upstream, event.requestId)
    if (receipt?.state !== "applied" || !receipt.resultJson)
      return fail("relay_event", "missing_backend_proof",
        "Backend edit must be applied before a draft_edited event is relayed")
    const command = validatedCommand(JSON.parse(receipt.bodyJson) as JsonValue, route, true)
    const outcome = JSON.parse(receipt.resultJson) as Record<string, unknown>
    if (command.method !== "edit_draft" || command.requestId !== event.requestId
      || command.draftId !== event.draftId
      || outcome.status !== "applied" || outcome.text !== event.text)
      return fail("relay_event", "backend_proof_mismatch",
        "Draft event does not match an applied backend edit receipt")
  }

  async function dispatchBackend(route: GatewayRoute, packet: OrderedEnvelope): Promise<HopProgress> {
    routeValidated(route)
    return consume(stream(route, "gateway_to_backend"), packet, async envelope => {
      const command = validatedCommand(envelope.body, route, true) as BackendCommand
      if (command.requestId !== envelope.messageId)
        return fail("backend_dispatch", "body_mismatch", "Backend request identity mismatch")
      if (command.method === "send") {
        if (typeof options.backend.send !== "function")
          return fail("backend_dispatch", "unsupported_operation", "Backend Send port is not configured")
        const result = await options.backend.send({
          userId: route.userId, requestId: envelope.messageId,
          conversationId: route.conversationId, input: command.input,
        })
        if (!result || typeof result.accepted !== "boolean"
          || result.sendId !== command.input.id
          || (result.reason !== undefined && typeof result.reason !== "string"))
          return fail("backend_dispatch", "invalid_backend_result",
            "Backend Send reply does not prove the exact native Send admission identity")
        return { status: result.accepted ? "applied" : "rejected",
          result: { status: result.accepted ? "accepted" : "rejected",
            accepted: result.accepted, sendId: result.sendId,
            ...(result.reason !== undefined ? { reason: result.reason } : {}) } }
      }
      if (command.method === "queue_draft") {
        if (typeof options.backend.queueDraft !== "function")
          return fail("backend_dispatch", "unsupported_operation", "Backend Draft queue port is not configured")
        const result = await options.backend.queueDraft({
          userId: route.userId, requestId: envelope.messageId,
          conversationId: route.conversationId, input: command.input,
        })
        if (!result || Object.keys(result).length !== 5
          || result.type !== "intervention" || result.status !== "queued"
          || result.id !== command.input.id
          || result.conversationId !== route.conversationId
          || result.text !== command.input.text)
          return fail("backend_dispatch", "invalid_backend_result",
            "Native Draft queue receipt does not prove exact identity and text")
        return { status: "applied", result: { status: "queued", type: "intervention",
          id: result.id, conversationId: result.conversationId, text: result.text } }
      }
      if (command.method === "remove_draft") {
        if (typeof options.backend.removeDraft !== "function")
          return fail("backend_dispatch", "unsupported_operation", "Backend Draft remove port is not configured")
        const result = await options.backend.removeDraft({
          userId: route.userId, requestId: envelope.messageId,
          conversationId: route.conversationId, draftId: command.draftId,
        })
        if (!result || Object.keys(result).length !== 1 || result.removed !== true)
          return fail("backend_dispatch", "invalid_backend_result",
            "Native Draft remove receipt does not prove removal")
        return { status: "applied", result: { status: "removed", removed: true,
          draftId: command.draftId } }
      }
      if (command.method === "confirm_draft") {
        if (typeof options.backend.confirmDraft !== "function")
          return fail("backend_dispatch", "unsupported_operation",
            "Backend Draft confirmation port is not configured")
        const result = await options.backend.confirmDraft({
          userId: route.userId, requestId: envelope.messageId,
          conversationId: route.conversationId, draftId: command.draftId,
        })
        // This proof confirms only that the native enqueue method returned,
        // NEVER that the Native Request callback accepted the message.
        // A separate source-verified draft_confirmed event is required.
        if (!result || Object.keys(result).length !== 3
          || result.accepted !== true || result.draftId !== command.draftId
          || result.confirmRequestId !== envelope.messageId)
          return fail("backend_dispatch", "invalid_backend_result",
            "Native Draft confirmation receipt is not bound to the exact outer request")
        return { status: "applied", result: {
          status: "accepted", accepted: true, draftId: command.draftId,
          confirmRequestId: envelope.messageId,
        } }
      }
      if (command.method === "edit_draft") {
        let result
        try {
          result = await options.backend.editDraft({
            userId: route.userId, requestId: envelope.messageId,
            conversationId: route.conversationId, draftId: command.draftId, text: command.text,
          })
        } catch (cause) {
          const classified = options.classifyBackendFailure?.(cause)
          if (classified?.kind !== "definitive_rejection"
            || classified.error !== cause) throw cause
          // This settlement is only a backend edit rejection receipt.
          // No draft_edited event is fabricated. A missing/ambiguous result
          // stays processing so the command cannot be replayed blindly.
          return { status: "rejected", result: {
            status: "rejected", error: preserveBackendError(cause),
          } }
        }
        if (result?.status === "applied" && typeof result.text === "string") {
          const receipt: JsonValue = { status: "applied", text: result.text }
          return { status: "applied", result: receipt }
        }
        if (result?.status === "rejected" && typeof result.reason === "string") {
          const receipt: JsonValue = { status: "rejected", reason: result.reason }
          return { status: "rejected", result: receipt }
        }
        return fail("backend_dispatch", "invalid_backend_result", "Backend edit receipt is invalid")
      }
      const result = command.method === "pause"
        ? await options.backend.pause({
          userId: route.userId, requestId: envelope.messageId,
          conversationId: route.conversationId, sendId: command.sendId,
        })
        : await options.backend.cancel({
          userId: route.userId, requestId: envelope.messageId,
          conversationId: route.conversationId,
        })
      if (!result || typeof result.accepted !== "boolean")
        return fail("backend_dispatch", "invalid_backend_result", "Backend control receipt is invalid")
      if (result.reason !== undefined && typeof result.reason !== "string")
        return fail("backend_dispatch", "invalid_backend_result", "Backend control reason is invalid")
      if (result.sendId !== undefined && typeof result.sendId !== "string")
        return fail("backend_dispatch", "invalid_backend_result", "Backend control sendId is invalid")
      return { status: result.accepted ? "applied" : "rejected",
        result: { status: result.accepted ? "accepted" : "rejected",
          accepted: result.accepted,
          ...(result.sendId ? { sendId: result.sendId } : {}),
          ...(result.reason ? { reason: result.reason } : {}) } }
    })
  }

  return {
    /** Client-side outbox write is committed BEFORE external network delivery. */
    publishClientCommand(route: GatewayRoute, messageId: string,
      command: ClientCommand): OrderedEnvelope {
      validatedCommand(command, route, false)
      return publish(stream(route, "app_to_gateway"), messageId, command)
    },
    /** Gateway forwards from an already authenticated client connection. */
    async receiveClientCommand(route: GatewayRoute, packet: OrderedEnvelope): Promise<HopProgress> {
      if (!packet || typeof packet !== "object")
        return fail("receive", "invalid_argument", "Ordered envelope is required")
      validatedCommand(packet.body, route, false)
      return await consume(stream(route, "app_to_gateway"), packet, async envelope => {
        const command = validatedCommand(envelope.body, route, false)
        const requestId = forwardRequestId(route, envelope.messageId)
        const forwarded = publish(stream(route, "gateway_to_backend"), requestId,
          { ...command, requestId })
        return { status: "applied", result: { status: "forwarded",
          requestId, backendSequence: forwarded.sequence } }
      })
    },
    /** Backend ingress must call this only once per delivered request/receipt. */
    receiveBackendCommand: dispatchBackend,
    /** Called by authenticated Backend event ingress; never synthesized here. */
    publishBackendEvent(route: GatewayRoute, eventId: string, event: BackendEvent): OrderedEnvelope {
      validatedEvent(event)
      return publish(stream(route, "backend_to_gateway"), eventId, event)
    },
    /** Gateway incoming backend event + durable outbox per authorized device. */
    async receiveBackendEvent(route: GatewayRoute, packet: OrderedEnvelope,
      clients: readonly GatewayRoute[]): Promise<HopProgress> {
      if (!packet || typeof packet !== "object")
        return fail("receive", "invalid_argument", "Ordered envelope is required")
      const event = validatedEvent(packet.body)
      if (!Array.isArray(clients) || clients.length === 0)
        return fail("relay_event", "invalid_argument", "At least one authorized recipient is required")
      for (const client of clients) {
        routeValidated(client)
        if (!sameBackendScope(route, client))
          return fail("relay_event", "scope_mismatch", "Recipient belongs to another backend/user")
      }
      // Check proof before staging a forged event, to avoid poisoning the lane.
      backendEditProof(route, event)
      return await consume(stream(route, "backend_to_gateway"), packet, async envelope => {
        const confirmed = validatedEvent(envelope.body)
        backendEditProof(route, confirmed)
        const forwarded: string[] = []
        for (const client of clients) {
          const result = publish(stream(client, "gateway_to_app"),
            envelope.messageId, envelope.body)
          forwarded.push(result.sequence)
        }
        return { status: "applied", result: { status: "relayed", clientSequences: forwarded } }
      })
    },
    /** App applies UI mutation only when a sequenced authoritative event is delivered. */
    async receiveClientEvent(route: GatewayRoute, packet: OrderedEnvelope,
      apply: (event: BackendEvent) => void | Promise<void>): Promise<HopProgress> {
      if (!packet || typeof packet !== "object")
        return fail("receive", "invalid_argument", "Ordered envelope is required")
      if (typeof apply !== "function")
        return fail("receive_event", "invalid_argument", "Client event consumer required")
      validatedEvent(packet.body)
      return await consume(stream(route, "gateway_to_app"), packet, async envelope => {
        await apply(validatedEvent(envelope.body))
        return { status: "applied", result: { status: "delivered" } }
      })
    },
    /** Transport resend is read-only; caller MUST NOT redispatch business operations. */
    replayOutgoing(route: GatewayRoute, direction: HopDirection, afterSequence: string,
      limit = 64) {
      const result = journal.replayOutgoing(stream(route, direction), afterSequence, limit)
      return { ...result, events: result.events.map(fromJournal) }
    },
    outgoingReceipt(route: GatewayRoute, direction: HopDirection, messageId: string) {
      const receipt = journal.outgoingReceipt(stream(route, direction), messageId)
      return receipt ? fromJournal(receipt) : null
    },
    incomingReceipt(route: GatewayRoute, direction: HopDirection, messageId: string) {
      return journal.incomingReceipt(stream(route, direction), messageId)
    },
    incomingCursor(route: GatewayRoute, direction: HopDirection): string {
      return journal.incomingCursor(stream(route, direction))
    },
    /** ACK reflects consumer receipt, not a backend Session/activity guarantee. */
    acknowledge(route: GatewayRoute, direction: HopDirection,
      receiverId: string, cursor: string): string {
      return journal.ackOutgoing(stream(route, direction), receiverId, cursor)
    },
    acknowledged(route: GatewayRoute, direction: HopDirection, receiverId: string): string {
      return journal.outgoingAck(stream(route, direction), receiverId)
    },
    close() {
      if (activeScopes.size !== 0)
        return fail("close", "active_receipts", "Cannot close transport with in-flight receipts")
      journal.close()
    },
  }
}
