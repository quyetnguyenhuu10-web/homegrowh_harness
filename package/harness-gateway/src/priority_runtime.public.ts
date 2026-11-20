import { createHash } from "node:crypto"
import { createPriorityTransport } from "@hh/priority-transport"
import type {
  TransportClaim, TransportDependency, TransportDirection, TransportInput,
  TransportOptions, TransportPriority,
} from "@hh/priority-transport"
import type {
  BackendEvent, ClientCommand, GatewayRoute, HopEnvelope, HopProgress,
  IncomingReceipt,
} from "./contracts.js"
type SupportedMethod = ClientCommand["method"]
type PriorityLane = NonNullable<GatewayRoute["priorityLane"]>
type TaskSource = "session" | "view"
/** Structural contracts keep the two Public adapters independent. */
export type ViewPageCommand = Readonly<{
  method: "view_page"
  conversationId: string
  viewId: string
  pageRequestId: number
  direction: "older" | "newer"
}>
export type ViewPageTransportReceipt = Readonly<{
  type: "view_page_receipt"
  requestId: string
  conversationId: string
  clientId: string
  viewId: string
  pageRequestId: number
  direction: "older" | "newer"
}>
/** Server supplies one durable View journal; this is NOT a second arbiter. */
export type ViewCommandTransportPort = Readonly<{
  publishClientPage(route: GatewayRoute, messageId: string,
    command: ViewPageCommand): HopEnvelope
  receiveClientPage(route: GatewayRoute, packet: HopEnvelope): Promise<HopProgress>
  receiveBackendPage(route: GatewayRoute, packet: HopEnvelope): Promise<HopProgress>
  publishVerifiedPageReceipt(route: GatewayRoute, requestId: string): HopEnvelope
  receiveBackendReceipt(route: GatewayRoute, packet: HopEnvelope): Promise<HopProgress>
  receiveClientReceipt(route: GatewayRoute, packet: HopEnvelope,
    apply: (receipt: ViewPageTransportReceipt) => void | Promise<void>): Promise<HopProgress>
  replayOutgoing(route: GatewayRoute, direction: TransportDirection,
    afterSequence: string, limit?: number): { events: HopEnvelope[]; nextSequence: string;
    hasMore: boolean; headSequence: string }
  outgoingReceipt(route: GatewayRoute, direction: TransportDirection,
    messageId: string): HopEnvelope | null
  incomingReceipt(route: GatewayRoute, direction: TransportDirection,
    messageId: string): IncomingReceipt | null
  incomingCursor(route: GatewayRoute, direction: TransportDirection): string
  acknowledge(route: GatewayRoute, direction: TransportDirection,
    receiverId: string, cursor: string): string
  acknowledged(route: GatewayRoute, direction: TransportDirection, receiverId: string): string
  close(): void
}>
/** The existing openGatewayTransport instance implements this port directly. */
export type GatewayTransportPort = Readonly<{
  publishClientCommand(route: GatewayRoute, messageId: string,
    command: ClientCommand): HopEnvelope
  receiveClientCommand(route: GatewayRoute, packet: HopEnvelope): Promise<HopProgress>
  receiveBackendCommand(route: GatewayRoute, packet: HopEnvelope): Promise<HopProgress>
  publishBackendEvent(route: GatewayRoute, eventId: string, event: BackendEvent): HopEnvelope
  receiveBackendEvent(route: GatewayRoute, packet: HopEnvelope,
    clients: readonly GatewayRoute[]): Promise<HopProgress>
  receiveClientEvent(route: GatewayRoute, packet: HopEnvelope,
    apply: (event: BackendEvent) => void | Promise<void>): Promise<HopProgress>
  replayOutgoing(route: GatewayRoute, direction: TransportDirection,
    afterSequence: string, limit?: number): { events: HopEnvelope[]; nextSequence: string;
    hasMore: boolean; headSequence: string }
  outgoingReceipt(route: GatewayRoute, direction: TransportDirection,
    messageId: string): HopEnvelope | null
  incomingReceipt(route: GatewayRoute, direction: TransportDirection,
    messageId: string): IncomingReceipt | null
  incomingCursor(route: GatewayRoute, direction: TransportDirection): string
  acknowledge(route: GatewayRoute, direction: TransportDirection,
    receiverId: string, cursor: string): string
  acknowledged(route: GatewayRoute, direction: TransportDirection, receiverId: string): string
  close(): void
}>
type EventCorrelation = Readonly<{
  requestId: string
  ownerId: string
  backendId: string
  method: SupportedMethod
  resultState: "applied" | "rejected"
  accepted: boolean
  sendId: string | null
  draftId: string | null
  text: string | null
}>
type ViewCorrelation = Readonly<{
  method: "view_page"
  requestId: string
  ownerId: string
  clientId: string
  backendId: string
}>
type TaskCorrelation = EventCorrelation | ViewCorrelation
type QueuedTask = {
  source: TaskSource
  route: GatewayRoute
  packet: HopEnvelope
  direction: TransportDirection
  ownerId: string
  recipients: readonly GatewayRoute[] | null
  correlation: TaskCorrelation | null
}
type DurableFollowup = Readonly<{
  source: TaskSource
  direction: TransportDirection
  route: GatewayRoute
  packet: HopEnvelope
  correlation: TaskCorrelation | null
  cause: TransportDependency
}>

export type GatewayPriorityReference = Readonly<{
  direction: TransportDirection
  streamId: string
  streamEpoch: string
  sequence: string
  messageId: string
  priority: TransportPriority
}>

export type GatewayPriorityDispatch = Readonly<{
  claim: TransportClaim
  progress: HopProgress
  /** Journal transport status; not a proof that Session entered a final state. */
  outcome: "delivered" | "rejected"
}>

export type PriorityGatewayOptions = Readonly<{
  /** Concrete journal-backed openGatewayTransport instance, supplied by app owner. */
  transport: GatewayTransportPort
  /** Optional per-device View journal sharing the SAME priority scheduler. */
  viewTransport?: ViewCommandTransportPort
  scheduler?: TransportOptions
  /** Application-owned consumer of actual, journal-ordered backend events. */
  applyClientEvent(route: GatewayRoute, event: BackendEvent): void | Promise<void>
  /** Informational receipt only: no Native render/pagination mutation. */
  applyClientViewReceipt?: (route: GatewayRoute,
    receipt: ViewPageTransportReceipt) => void | Promise<void>
}>

/** Six-field error for errors originating at this composition boundary. */
export class GatewayPriorityFault extends Error {
  readonly source = "harness_gateway"
  readonly operation: string
  readonly type: string
  readonly data: unknown[]
  readonly causes: readonly never[] = []
  constructor(operation: string, type: string, message: string, facts: unknown[] = []) {
    super(message)
    this.name = "GatewayPriorityFault"
    this.operation = operation
    this.type = type
    this.data = facts
  }
}

function fail(operation: string, type: string, message: string): never {
  throw new GatewayPriorityFault(operation, type, message)
}
function id(input: unknown, name: string): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 256
    || input.includes("\0"))
    return fail("validate", "invalid_argument", name + " is invalid")
  return input
}
function laneForMethod(method: unknown): PriorityLane {
  if (method === "cancel") return "stop"
  if (method === "edit_draft" || method === "queue_draft"
    || method === "remove_draft" || method === "confirm_draft")
    return "intervention"
  if (method === "pause") return "pause"
  if (method === "send") return "start"
  return fail("admit", "unsupported_operation",
    "Gateway supports send, cancel, pause and native Draft queue/edit/remove/confirm")
}
function trustedRoute(route: GatewayRoute, lane: PriorityLane): GatewayRoute {
  if (!route || typeof route !== "object")
    return fail("route", "invalid_argument", "Authenticated route is required")
  for (const field of ["userId", "conversationId", "backendId", "clientId", "streamEpoch"] as const)
    id(route[field], field)
  if (route.priorityLane !== undefined && route.priorityLane !== lane)
    return fail("route", "scope_mismatch", "Trusted lane conflicts with verified operation")
  return { ...route, priorityLane: lane }
}
function ownerId(route: GatewayRoute): string {
  const identity = JSON.stringify([route.userId, route.conversationId,
    route.backendId, route.streamEpoch])
  return "owner:" + createHash("sha256").update(identity).digest("hex")
}
function keyOf(packet: TransportDependency): string {
  return JSON.stringify([packet.direction, packet.streamId, packet.streamEpoch, packet.sequence])
}
function json(value: unknown): string {
  return JSON.stringify(value)
}
function digest(value: string): string {
  return "sha256:" + createHash("sha256").update(value, "utf8").digest("hex")
}
function eventKind(event: BackendEvent, correlation: EventCorrelation): string {
  if (correlation.method === "send" || correlation.method === "queue_draft"
    || correlation.method === "remove_draft" || correlation.method === "confirm_draft")
    return fail("classify_event", "uncorrelated_event",
      "Send/Draft command receipt is not Native Request inclusion proof")
  if (correlation.resultState !== "applied" || !correlation.accepted)
    return fail("classify_event", "missing_backend_proof",
      "Backend command was rejected or is not authoritatively accepted")
  if (event.type === "draft_edited") {
    if (correlation.method !== "edit_draft" || event.requestId !== correlation.requestId
      || event.draftId !== correlation.draftId || event.text !== correlation.text)
      return fail("classify_event", "backend_proof_mismatch",
        "Draft event does not match applied edit receipt")
    return "draft_queue"
  }
  if (!event.requestId || event.requestId !== correlation.requestId)
    return fail("classify_event", "uncorrelated_event",
      "Session state requires explicit verified requestId correlation")
  if (correlation.method === "cancel" && event.state === "finalized"
    && correlation.sendId !== null && event.sendId === correlation.sendId)
    return "stop_finalization"
  if (correlation.method === "pause"
    && (event.state === "pausing" || event.state === "paused")
    && correlation.sendId !== null && event.sendId === correlation.sendId)
    return "pause_activity"
  return fail("classify_event", "backend_proof_mismatch",
    "Session state does not prove matching Stop/Pause operation and sendId")
}

/**
 * Actual four-hop application composition. Each dispatchOne call claims only
 * one ready lane head; callers may dispatch concurrently on independent lanes.
 *
 * Caller MUST authenticate/authorize routes and backend ingress before invoking
 * this API. Returned backend event priorities depend on durable backend receipts
 * and explicit requestId/sendId correlation, never on client-provided flags.
 */
export function openPriorityGatewayRuntime(options: PriorityGatewayOptions) {
  if (!options || !options.transport || typeof options.applyClientEvent !== "function")
    return fail("open", "invalid_argument",
      "A journal-backed GatewayTransportPort and client event consumer are required")
  const transport = options.transport
  const viewTransport = options.viewTransport
  if (viewTransport && typeof options.applyClientViewReceipt !== "function")
    return fail("open", "invalid_argument", "A read-only View receipt consumer is required")
  const priority = createPriorityTransport(options.scheduler)
  const tasks = new Map<string, QueuedTask>()
  const deferredOutbox: DurableFollowup[] = []
  const registeredLanes = new Set<string>()
  const correlations = new Map<string, EventCorrelation>()
  const maxQueued = options.scheduler?.maxQueued ?? 1024
  const maxPerLane = options.scheduler?.maxPerLane ?? 256
  const reservedControl = options.scheduler?.reservedControlSlots ?? Math.min(32, maxQueued - 1)
  const reservedStop = options.scheduler?.reservedStopSlots ?? Math.min(8, reservedControl)
  let closed = false

  function assertOpen() {
    if (closed) fail("runtime", "closed", "Priority Gateway runtime has been closed")
  }
  function proofKey(owner: string, requestId: string): string {
    return JSON.stringify([owner, requestId])
  }
  /** View ownership is per DEVICE; Session events retain their owner-wide fan-out. */
  function viewOwnerId(route: GatewayRoute): string {
    return "view-owner:" + createHash("sha256")
      .update(JSON.stringify([route.userId, route.conversationId, route.backendId,
        route.clientId, route.streamEpoch]), "utf8").digest("hex")
  }
  function taskOwner(source: TaskSource, route: GatewayRoute): string {
    return source === "view" ? viewOwnerId(route) : ownerId(route)
  }
  function schedulerCorrelationId(owner: string, requestId: string): string {
    return "corr:" + createHash("sha256")
      .update(proofKey(owner, requestId), "utf8").digest("hex")
  }
  function ref(packet: HopEnvelope, direction: TransportDirection,
    rank: TransportPriority): GatewayPriorityReference {
    return { direction, streamId: packet.streamId, streamEpoch: packet.streamEpoch,
      sequence: packet.sequence, messageId: packet.messageId, priority: rank }
  }
  function taskKey(direction: TransportDirection, packet: HopEnvelope): string {
    return keyOf({ direction, streamId: packet.streamId, streamEpoch: packet.streamEpoch,
      sequence: packet.sequence })
  }
  function routeLaneKey(direction: TransportDirection, route: GatewayRoute,
    source: TaskSource): string {
    const clientScoped = source === "view" || direction === "app_to_gateway"
      || direction === "gateway_to_app"
    return JSON.stringify([direction, route.userId, route.conversationId, route.backendId,
      clientScoped ? route.clientId : null, route.priorityLane, route.streamEpoch])
  }
  function priorityForRoute(route: GatewayRoute): TransportPriority {
    switch (route.priorityLane) {
      case "stop": return "P0"
      case "intervention": return "P1"
      case "pause": return "P2"
      case "start": return "P3"
      default: return fail("admit", "invalid_argument", "Explicit trusted priority lane required")
    }
  }
  function queueLimit(rank: TransportPriority): number {
    return rank === "P0" ? maxQueued : rank === "P3"
      ? maxQueued - reservedControl : maxQueued - reservedStop
  }
  /**
   * Avoid consuming an irreversible journal sequence for a new ingress while
   * the in-memory queue is already full. Existing journal IDs remain admissible
   * read-only duplicates (exact identity checked by the journal).
   */
  function preflightIngress(direction: TransportDirection, route: GatewayRoute,
    messageId: string, source: TaskSource = "session") {
    if (source === "view"
      ? viewTransport!.outgoingReceipt(route, direction, messageId)
      : transport.outgoingReceipt(route, direction, messageId)) return
    const capacity = queueLimit(priorityForRoute(route))
    if (priority.stats().queued + deferredOutbox.length >= capacity)
      return fail("admit", "queue_full", "Reserved scheduler capacity reached before journal publish")
    const laneKey = routeLaneKey(direction, route, source)
    let pending = 0
    for (const task of tasks.values()) {
      if (routeLaneKey(task.direction, task.route, task.source) === laneKey) pending++
    }
    for (const task of deferredOutbox) {
      if (routeLaneKey(task.direction, task.route, task.source) === laneKey) pending++
    }
    if (pending >= maxPerLane)
      return fail("admit", "lane_full", "Lane capacity reached before journal publish")
  }
  function queuePacket(
    direction: TransportDirection,
    route: GatewayRoute,
    packet: HopEnvelope,
    recipients: readonly GatewayRoute[] | null,
    correlation: TaskCorrelation | null,
    cause: TransportDependency | null,
    ready: boolean,
    source: TaskSource = "session",
  ): GatewayPriorityReference {
    assertOpen()
    const owner = taskOwner(source, route)
    const scope = { direction, streamId: packet.streamId, streamEpoch: packet.streamEpoch }
    const laneKey = JSON.stringify(scope)
    if (!registeredLanes.has(laneKey)) {
      // The journal's applied cursor, not the outbound head, is the only safe
      // bootstrap watermark. Unreconciled outgoing predecessors block a gap.
      priority.registerLane({ ...scope, ownerId: owner,
        settledThrough: source === "view"
          ? viewTransport!.incomingCursor(route, direction)
          : transport.incomingCursor(route, direction) })
      registeredLanes.add(laneKey)
    }
    const backendEvent = direction === "backend_to_gateway" || direction === "gateway_to_app"
    if (source === "view" && backendEvent) {
      const viewReceipt = packet.body as unknown as ViewPageTransportReceipt
      if (!correlation || correlation.method !== "view_page"
        || viewReceipt.type !== "view_page_receipt"
        || viewReceipt.requestId !== correlation.requestId
        || viewReceipt.clientId !== route.clientId
        || viewReceipt.conversationId !== route.conversationId
        || correlation.ownerId !== owner || correlation.clientId !== route.clientId
        || correlation.backendId !== route.backendId)
        return fail("enqueue", "backend_proof_mismatch", "View receipt or device correlation differs")
    }
    const correlationId = backendEvent
      ? schedulerCorrelationId(owner, correlation!.requestId) : null
    const body = backendEvent
      ? json({ requestId: correlationId,
        eventType: source === "view" ? "view_page_receipt"
          : eventKind(packet.body as BackendEvent, correlation as EventCorrelation) })
      : json(packet.body)
    const input: TransportInput = backendEvent
      ? { ...scope, kind: "backend_event", sequence: packet.sequence,
        messageId: packet.messageId, ownerId: owner, bodyJson: body,
        bodyHash: digest(body), correlationId: correlationId!,
        ...(cause ? { dependsOn: [cause] } : {}) }
      : { ...scope, kind: "request", sequence: packet.sequence,
        messageId: packet.messageId, ownerId: owner, bodyJson: body,
        bodyHash: packet.bodyHash, ...(cause ? { dependsOn: [cause] } : {}) }
    if (backendEvent)
      priority.registerCorrelation({
        correlationId: correlationId!, ownerId: owner, method: correlation!.method,
      })
    const admission = priority.enqueue(input)
    const key = taskKey(direction, packet)
    const previous = tasks.get(key)
    if (admission.status === "accepted") {
      tasks.set(key, { source, route, packet, direction, ownerId: owner, recipients, correlation })
      if (ready) priority.markReady({ ...scope, sequence: packet.sequence })
    } else if (previous) {
      // A duplicate journal envelope cannot gain additional recipients in
      // another call or silently rebind its original trusted route.
      if (previous.source !== source || JSON.stringify([previous.route, previous.recipients]) !==
        JSON.stringify([route, recipients]))
        return fail("enqueue", "duplicate_identity", "Duplicate admission changed route or recipients")
      if (ready) priority.markReady({ ...scope, sequence: packet.sequence })
    }
    return ref(packet, direction, admission.priority)
  }
  function settled(result: HopProgress, packet: HopEnvelope): HopProgress["settled"][number] {
    if (result.unresolved)
      return fail("dispatch", "unresolved", "Journal has unresolved in-flight side effect")
    const receipts = result.settled.filter(receipt =>
      receipt.messageId === packet.messageId && receipt.sequence === packet.sequence)
    if (receipts.length !== 1)
      return fail("dispatch", "unresolved",
        "No new exact journal receipt: never replay business requests from a duplicate")
    return receipts[0]!
  }
  function backendCorrelation(
    task: QueuedTask, result: HopProgress,
  ): EventCorrelation {
    const receipt = settled(result, task.packet)
    const command = task.packet.body as Extract<ClientCommand, { method: SupportedMethod }> & {
      requestId: string
    }
    const method = command.method
    laneForMethod(method)
    if (command.requestId !== task.packet.messageId)
      return fail("correlation", "body_mismatch", "Backend command and receipt identity differ")
    if (receipt.resultJson === null)
      return fail("correlation", "missing_backend_proof", "Backend receipt payload is required")
    const outcome = JSON.parse(receipt.resultJson) as Record<string, unknown>
    if (receipt.state !== "applied" && receipt.state !== "rejected")
      return fail("correlation", "missing_backend_proof", "Backend command has no terminal receipt")
    if (method === "edit_draft" && receipt.state === "applied"
      && (outcome.status !== "applied" || typeof outcome.text !== "string"))
      return fail("correlation", "backend_proof_mismatch", "Applied edit receipt is invalid")
    if (method === "queue_draft" && (receipt.state !== "applied"
      || outcome.status !== "queued" || outcome.type !== "intervention"
      || outcome.id !== command.input.id || outcome.conversationId !== command.conversationId
      || outcome.text !== command.input.text
      || Object.keys(outcome).length !== 5))
      return fail("correlation", "backend_proof_mismatch", "Native queue receipt identity/status mismatch")
    if (method === "remove_draft" && (receipt.state !== "applied"
      || outcome.status !== "removed" || outcome.removed !== true
      || outcome.draftId !== command.draftId || Object.keys(outcome).length !== 3))
      return fail("correlation", "backend_proof_mismatch", "Native remove receipt identity/status mismatch")
    if (method === "confirm_draft" && (receipt.state !== "applied"
      || outcome.status !== "accepted" || outcome.accepted !== true
      || outcome.draftId !== command.draftId
      || outcome.confirmRequestId !== command.requestId
      || Object.keys(outcome).length !== 4))
      return fail("correlation", "backend_proof_mismatch",
        "Native Draft confirmation must match exact request ID and Draft ID")
    if (method === "send" && (outcome.sendId !== command.input.id
      || (receipt.state === "applied" && (outcome.status !== "accepted"
        || outcome.accepted !== true))
      || (receipt.state === "rejected" && (outcome.status !== "rejected"
        || outcome.accepted !== false))))
      return fail("correlation", "backend_proof_mismatch", "Native Send receipt identity/status mismatch")
    if (method !== "edit_draft" && method !== "queue_draft"
      && method !== "remove_draft" && receipt.state === "applied"
      && (outcome.status !== "accepted" || outcome.accepted !== true))
      return fail("correlation", "backend_proof_mismatch", "Accepted command receipt is invalid")
    if (method === "pause" && typeof outcome.sendId === "string"
      && outcome.sendId !== command.sendId)
      return fail("correlation", "backend_proof_mismatch", "Pause receipt sendId differs from request")
    return {
      requestId: task.packet.messageId, ownerId: task.ownerId,
      backendId: task.route.backendId, method,
      resultState: receipt.state,
      accepted: receipt.state === "applied" &&
        (method === "edit_draft" || method === "queue_draft" || method === "remove_draft"
          || outcome.accepted === true),
      sendId: method === "send" ? command.input.id :
        method === "pause" ? command.sendId :
        method === "cancel" && typeof outcome.sendId === "string" ? outcome.sendId : null,
      draftId: method === "edit_draft" || method === "remove_draft"
        || method === "confirm_draft" ? command.draftId
        : method === "queue_draft" ? command.input.id : null,
      text: method === "edit_draft" && receipt.state === "applied"
        ? outcome.text as string : null,
    }
  }
  function eventRoute(route: GatewayRoute, event: BackendEvent): {
    route: GatewayRoute; correlation: EventCorrelation
  } {
    assertOpen()
    if (!event || typeof event !== "object" || typeof event.requestId !== "string")
      return fail("event", "uncorrelated_event",
        "Only real backend events carrying requestId can enter priority transport")
    const correlation = correlations.get(proofKey(ownerId(route), event.requestId))
    if (!correlation || correlation.backendId !== route.backendId)
      return fail("event", "missing_backend_proof",
        "No authoritative backend receipt for this requestId/owner")
    const ranked = trustedRoute(route, laneForMethod(correlation.method))
    eventKind(event, correlation)
    return { route: ranked, correlation }
  }
  function eventRecipients(source: GatewayRoute, recipients: readonly GatewayRoute[],
    priorityLane: PriorityLane): readonly GatewayRoute[] {
    if (!Array.isArray(recipients) || recipients.length === 0)
      return fail("event", "invalid_argument", "An authorized device list is required")
    const seen = new Set<string>()
    return recipients.map(input => {
      const receiver = trustedRoute(input, priorityLane)
      if (ownerId(receiver) !== ownerId(source) || receiver.backendId !== source.backendId)
        return fail("event", "scope_mismatch", "Recipient owner differs from backend owner")
      if (seen.has(receiver.clientId))
        return fail("event", "duplicate_identity", "Same device listed twice")
      seen.add(receiver.clientId)
      return receiver
    })
  }
  function viewCorrelation(route: GatewayRoute, requestId: string): ViewCorrelation {
    return { requestId: id(requestId, "View requestId"),
      method: "view_page", ownerId: viewOwnerId(route),
      clientId: route.clientId, backendId: route.backendId }
  }
  function requireViewTransport(): ViewCommandTransportPort {
    if (!viewTransport)
      return fail("view", "unsupported_operation", "View transport is not configured")
    return viewTransport
  }
  /** Bootstrap already-settled upstream View lanes on explicit crash recovery. */
  function seedViewLane(route: GatewayRoute, direction: TransportDirection,
    packet: HopEnvelope): void {
    const scope = { direction, streamId: packet.streamId, streamEpoch: packet.streamEpoch }
    const key = JSON.stringify(scope)
    if (registeredLanes.has(key)) return
    priority.registerLane({ ...scope, ownerId: viewOwnerId(route),
      settledThrough: requireViewTransport().incomingCursor(route, direction) })
    registeredLanes.add(key)
  }
  /** Stage only already journaled outgoing packets; never re-execute a source request. */
  function flushDurableOutbox(): void {
    deferredOutbox.sort((a, b) =>
      ["P0", "P1", "P2", "P3"].indexOf(priorityForRoute(a.route))
      - ["P0", "P1", "P2", "P3"].indexOf(priorityForRoute(b.route)))
    for (let i = 0; i < deferredOutbox.length;) {
      const task = deferredOutbox[i]!
      try {
        queuePacket(task.direction, task.route, task.packet, null,
          task.correlation, task.cause, true, task.source)
        deferredOutbox.splice(i, 1)
      } catch (error) {
        if (error && typeof error === "object" && "type" in error
          && (error.type === "queue_full" || error.type === "lane_full"
            || error.type === "sequence_gap"))
          i++
        else throw error
      }
    }
  }

  return {
    /** View Page enters the same P0/P1/P2/P3 arbiter as Session commands. */
    submitClientViewPage(
      route: GatewayRoute, messageId: string, command: ViewPageCommand,
      admission: Readonly<{ ready?: boolean }> = {},
    ): GatewayPriorityReference {
      assertOpen()
      id(messageId, "View messageId")
      const source = trustedRoute(route, "start")
      const view = requireViewTransport()
      flushDurableOutbox()
      preflightIngress("app_to_gateway", source, messageId, "view")
      const packet = view.publishClientPage(source, messageId, command)
      // The journal has already compared the duplicate message ID and exact
      // canonical body. Once ingress was claimed/settled, it is a read-only
      // reference, never permission to run a Page callback a second time.
      const existing = view.incomingReceipt(source, "app_to_gateway", messageId)
      if (existing && existing.state !== "staged")
        return ref(packet, "app_to_gateway", "P3")
      return queuePacket("app_to_gateway", source, packet, null, null, null,
        admission.ready !== false, "view")
    },
    /**
     * Explicit read-only crash recovery once Native View is durably APPLIED.
     * Resume the remaining P3 receipt hop through this arbiter; NEVER run Native.
     */
    resumeAppliedViewReceipt(route: GatewayRoute,
      requestId: string): GatewayPriorityReference | null {
      assertOpen()
      const source = trustedRoute(route, "start")
      const view = requireViewTransport()
      id(requestId, "View requestId")
      const applied = view.incomingReceipt(source, "gateway_to_backend", requestId)
      const backendPacket = view.outgoingReceipt(source, "gateway_to_backend", requestId)
      if (applied?.state !== "applied" || !backendPacket
        || applied.sequence !== backendPacket.sequence)
        return fail("resume_view", "missing_backend_proof",
          "Only a proven applied Backend View page may resume its transport receipt")
      seedViewLane(source, "gateway_to_backend", backendPacket)
      const event = view.publishVerifiedPageReceipt(source, requestId)
      let direction: TransportDirection = "backend_to_gateway"
      let packet = event
      let cause: TransportDependency = { direction: "gateway_to_backend",
        streamId: backendPacket.streamId, streamEpoch: backendPacket.streamEpoch,
        sequence: backendPacket.sequence }
      if (view.incomingReceipt(source, "backend_to_gateway", event.messageId)?.state === "applied") {
        seedViewLane(source, "backend_to_gateway", event)
        direction = "gateway_to_app"
        const downstream = view.outgoingReceipt(source, direction, event.messageId)
        if (!downstream)
          return fail("resume_view", "missing_backend_proof",
            "Applied View relay has no original device outbox")
        if (view.incomingReceipt(source, direction, downstream.messageId)?.state === "applied")
          return null
        packet = downstream
        cause = { direction: "backend_to_gateway", streamId: event.streamId,
          streamEpoch: event.streamEpoch, sequence: event.sequence }
      }
      flushDurableOutbox()
      const pending = deferredOutbox.find(item => item.source === "view"
        && item.direction === direction && item.packet.streamId === packet.streamId
        && item.packet.sequence === packet.sequence)
      if (pending) return ref(packet, direction, "P3")
      return queuePacket(direction, source, packet, null,
        viewCorrelation(source, requestId), cause, true, "view")
    },
    /** Allocate a durable client outbox sequence before scheduler admission. */
    submitClientCommand(
      route: GatewayRoute, messageId: string, command: ClientCommand,
      admission: Readonly<{ ready?: boolean }> = {},
    ): GatewayPriorityReference {
      assertOpen()
      id(messageId, "messageId")
      const method = (command as ClientCommand | undefined)?.method
      const source = trustedRoute(route, laneForMethod(method))
      flushDurableOutbox()
      preflightIngress("app_to_gateway", source, messageId)
      const packet = transport.publishClientCommand(source, messageId, command)
      return queuePacket("app_to_gateway", source, packet, null, null, null,
        admission.ready !== false)
    },
    /** Verify backend result and correlation before classifying relay priority. */
    publishAuthoritativeEvent(
      route: GatewayRoute, eventId: string, event: BackendEvent,
      clients: readonly GatewayRoute[],
      admission: Readonly<{ ready?: boolean }> = {},
    ): GatewayPriorityReference {
      assertOpen()
      id(eventId, "eventId")
      const proven = eventRoute(route, event)
      const receivers = eventRecipients(proven.route, clients,
        proven.route.priorityLane!)
      if (receivers.length + deferredOutbox.length > maxQueued)
        return fail("event", "queue_full", "Authorized event fan-out exceeds bounded deferred capacity")
      flushDurableOutbox()
      preflightIngress("backend_to_gateway", proven.route, eventId)
      const packet = transport.publishBackendEvent(proven.route, eventId, event)
      return queuePacket("backend_to_gateway", proven.route, packet,
        receivers, proven.correlation, null, admission.ready !== false)
    },
    /** For admission admitted with ready:false, only after owner verification. */
    markReady(reference: GatewayPriorityReference): boolean {
      assertOpen()
      return priority.markReady(reference)
    },
    /**
     * Execute one ready claimed head. Independent calls can overlap.
     * No response is synthesized: only original backend events reach devices.
     */
    async dispatchOne(direction?: TransportDirection): Promise<GatewayPriorityDispatch | null> {
      assertOpen()
      flushDurableOutbox()
      const claim = priority.claimNext(direction)
      if (!claim) return null
      const key = keyOf(claim)
      const task = tasks.get(key)
      if (!task || task.ownerId !== claim.ownerId)
        return fail("dispatch", "invalid_state", "Claim has no matching admission metadata")
      let progress: HopProgress
      const followups: DurableFollowup[] = []
      const cause = { direction: claim.direction, streamId: claim.streamId,
        streamEpoch: claim.streamEpoch, sequence: claim.sequence }
      if (task.source === "view" && claim.direction === "app_to_gateway") {
        const view = requireViewTransport()
        progress = await view.receiveClientPage(task.route, task.packet)
        const receipt = settled(progress, task.packet)
        if (receipt.state !== "applied" || !receipt.resultJson)
          return fail("dispatch", "missing_backend_proof", "View forwarding is not durably applied")
        const forwarded = JSON.parse(receipt.resultJson) as Record<string, unknown>
        const requestId = id(forwarded.requestId, "View forwarded requestId")
        const packet = view.outgoingReceipt(task.route, "gateway_to_backend", requestId)
        if (!packet || forwarded.backendSequence !== packet.sequence)
          return fail("dispatch", "missing_backend_proof", "View forwarded outbox is missing")
        followups.push({ source: "view", direction: "gateway_to_backend",
          route: task.route, packet, correlation: null, cause })
      } else if (task.source === "view" && claim.direction === "gateway_to_backend") {
        const view = requireViewTransport()
        progress = await view.receiveBackendPage(task.route, task.packet)
        const receipt = settled(progress, task.packet)
        if (receipt.state !== "applied")
          return fail("dispatch", "missing_backend_proof", "Native View page is not proven applied")
        // Proof is derived only from the persisted applied Backend result.
        // This receipt is informational; it never synthesizes a render batch.
        const packet = view.publishVerifiedPageReceipt(task.route, task.packet.messageId)
        followups.push({ source: "view", direction: "backend_to_gateway",
          route: task.route, packet,
          correlation: viewCorrelation(task.route, task.packet.messageId), cause })
      } else if (task.source === "view" && claim.direction === "backend_to_gateway") {
        const view = requireViewTransport()
        progress = await view.receiveBackendReceipt(task.route, task.packet)
        const receipt = settled(progress, task.packet)
        if (receipt.state !== "applied")
          return fail("dispatch", "missing_backend_proof", "View receipt relay was not applied")
        const packet = view.outgoingReceipt(task.route, "gateway_to_app", task.packet.messageId)
        if (!packet)
          return fail("dispatch", "missing_backend_proof", "View device receipt outbox is missing")
        followups.push({ source: "view", direction: "gateway_to_app",
          route: task.route, packet, correlation: task.correlation, cause })
      } else if (task.source === "view" && claim.direction === "gateway_to_app") {
        progress = await requireViewTransport().receiveClientReceipt(task.route, task.packet,
          receipt => options.applyClientViewReceipt!(task.route, receipt))
      } else if (claim.direction === "app_to_gateway") {
        progress = await transport.receiveClientCommand(task.route, task.packet)
        const receipt = settled(progress, task.packet)
        if (receipt.state !== "applied" || !receipt.resultJson)
          return fail("dispatch", "missing_backend_proof", "Gateway did not persist forwarding receipt")
        const forwarded = JSON.parse(receipt.resultJson) as Record<string, unknown>
        const requestId = id(forwarded.requestId, "forwarded requestId")
        const packet = transport.outgoingReceipt(task.route, "gateway_to_backend", requestId)
        if (!packet || packet.sequence !== forwarded.backendSequence)
          return fail("dispatch", "missing_backend_proof", "Forwarding outbox record is not durable")
        followups.push({ source: "session", direction: "gateway_to_backend", route: task.route,
          packet, correlation: null, cause })
      } else if (claim.direction === "gateway_to_backend") {
        progress = await transport.receiveBackendCommand(task.route, task.packet)
        const correlation = backendCorrelation(task, progress)
        const correlationKey = proofKey(correlation.ownerId, correlation.requestId)
        const previous = correlations.get(correlationKey)
        if (previous && JSON.stringify(previous) !== JSON.stringify(correlation))
          return fail("dispatch", "duplicate_identity", "Backend correlation proof changed")
        correlations.set(correlationKey, correlation)
      } else if (claim.direction === "backend_to_gateway") {
        if (!task.recipients || !task.correlation)
          return fail("dispatch", "invalid_state", "Event recipients and correlation required")
        progress = await transport.receiveBackendEvent(task.route, task.packet, task.recipients)
        const receipt = settled(progress, task.packet)
        if (receipt.state !== "applied")
          return fail("dispatch", "missing_backend_proof", "Backend event has no applied relay receipt")
        for (const receiver of task.recipients) {
          const outbound = transport.outgoingReceipt(receiver, "gateway_to_app",
            task.packet.messageId)
          if (!outbound)
            return fail("dispatch", "missing_backend_proof", "Device event outbox is not durable")
          followups.push({ source: "session", direction: "gateway_to_app", route: receiver,
            packet: outbound, correlation: task.correlation, cause })
        }
      } else {
        progress = await transport.receiveClientEvent(task.route, task.packet,
          event => options.applyClientEvent(task.route, event))
      }
      const receipt = settled(progress, task.packet)
      const outcome = receipt.state === "rejected" ? "rejected" : "delivered"
      if (deferredOutbox.length + followups.length > maxQueued)
        return fail("dispatch", "queue_full", "Deferred outbox capacity exhausted; reconcile receipt")
      deferredOutbox.push(...followups)
      priority.settle(claim.claimId, outcome)
      tasks.delete(key)
      flushDurableOutbox()
      return { claim, progress, outcome }
    },
    /** Read-only journal inspection; never redispatch lost-ACK business requests. */
    replayOutgoing(route: GatewayRoute, direction: TransportDirection,
      afterSequence: string, limit?: number) {
      return transport.replayOutgoing(route, direction, afterSequence, limit)
    },
    /** View journal operations are explicitly separate from Session cursors. */
    replayViewOutgoing(route: GatewayRoute, direction: TransportDirection,
      afterSequence: string, limit?: number) {
      return requireViewTransport().replayOutgoing(trustedRoute(route, "start"),
        direction, afterSequence, limit)
    },
    viewOutgoingReceipt(route: GatewayRoute, direction: TransportDirection, messageId: string) {
      return requireViewTransport().outgoingReceipt(trustedRoute(route, "start"),
        direction, messageId)
    },
    viewIncomingReceipt(route: GatewayRoute, direction: TransportDirection, messageId: string) {
      return requireViewTransport().incomingReceipt(trustedRoute(route, "start"),
        direction, messageId)
    },
    viewIncomingCursor(route: GatewayRoute, direction: TransportDirection): string {
      return requireViewTransport().incomingCursor(trustedRoute(route, "start"), direction)
    },
    acknowledgeView(route: GatewayRoute, direction: TransportDirection,
      receiverId: string, cursor: string): string {
      return requireViewTransport().acknowledge(trustedRoute(route, "start"),
        direction, receiverId, cursor)
    },
    acknowledgedView(route: GatewayRoute, direction: TransportDirection, receiverId: string): string {
      return requireViewTransport().acknowledged(trustedRoute(route, "start"),
        direction, receiverId)
    },
    incomingReceipt(route: GatewayRoute, direction: TransportDirection, messageId: string) {
      return transport.incomingReceipt(route, direction, messageId)
    },
    incomingCursor(route: GatewayRoute, direction: TransportDirection): string {
      return transport.incomingCursor(route, direction)
    },
    acknowledge(route: GatewayRoute, direction: TransportDirection,
      receiverId: string, cursor: string) {
      return transport.acknowledge(route, direction, receiverId, cursor)
    },
    acknowledged(route: GatewayRoute, direction: TransportDirection, receiverId: string) {
      return transport.acknowledged(route, direction, receiverId)
    },
    stats() { return { ...priority.stats(), deferredOutbox: deferredOutbox.length } },
    close() {
      if (closed) return
      const pending = priority.stats().queued !== 0 || priority.stats().inFlight !== 0
        || deferredOutbox.length !== 0
      // Closing must release the SQLite handle even if a native request's
      // outcome is ambiguous. Its journal claim remains processing, and a
      // reopened transport NEVER retries that side effect by itself.
      try {
        if (pending)
          return fail("close", "pending_handoff",
            "Pending or ambiguous admissions require journal reconciliation before close")
      } finally {
        try { transport.close() }
        finally {
          try { viewTransport?.close() }
          finally { closed = true }
        }
      }
    },
  }
}
