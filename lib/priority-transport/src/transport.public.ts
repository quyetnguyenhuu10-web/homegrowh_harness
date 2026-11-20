/**
 * In-memory priority admission for independent, already sequenced transport lanes.
 * The owner composes authentication, durable sequence journals, backend correlation,
 * and authoritative handoff receipts. No dependency, I/O, retry or side effects.
 */
export type TransportDirection =
  | "app_to_gateway" | "gateway_to_backend"
  | "backend_to_gateway" | "gateway_to_app"
export type TransportMethod =
  | "cancel" | "queue_draft" | "edit_draft" | "remove_draft"
  | "confirm_draft" | "pause" | "send" | "view_page"
export type TransportPriority = "P0" | "P1" | "P2" | "P3"

export type TransportLane = Readonly<{
  direction: TransportDirection
  streamId: string
  streamEpoch: string
}>
export type TransportDependency = Readonly<TransportLane & { sequence: string }>
export type TransportEnvelope = Readonly<TransportLane & {
  sequence: string
  messageId: string
  ownerId: string
  bodyJson: string
  bodyHash: string
  dependsOn?: readonly TransportDependency[]
}>
export type TransportRequest = TransportEnvelope & Readonly<{ kind: "request" }>
export type TransportBackendEvent = TransportEnvelope & Readonly<{
  kind: "backend_event"
  correlationId: string
}>
export type TransportInput = TransportRequest | TransportBackendEvent
export type TransportClaim = Readonly<TransportLane & {
  claimId: string
  sequence: string
  messageId: string
  ownerId: string
  bodyJson: string
  bodyHash: string
  kind: TransportInput["kind"]
  priority: TransportPriority
  method: TransportMethod
}>
export type TransportFaultType =
  | "invalid_argument" | "invalid_sequence" | "sequence_gap" | "sequence_exhausted"
  | "epoch_mismatch" | "owner_mismatch" | "duplicate_identity" | "body_mismatch"
  | "receipt_unavailable" | "queue_full" | "lane_full" | "inflight_full"
  | "unknown_correlation" | "unsupported_operation" | "causal_cycle"
  | "invalid_state" | "missing_lane"

/** Six-field HHError representation, with the library-specific type in data. */
export class PriorityTransportFault extends Error {
  readonly source = "priority_transport"
  readonly operation: string
  readonly type: TransportFaultType
  readonly data: unknown[]
  readonly causes: PriorityTransportFault[] = []
  constructor(operation: string, type: TransportFaultType, message: string) {
    super(message)
    this.name = "PriorityTransportFault"
    this.operation = operation
    this.type = type
    this.data = [{ code: type }]
  }
}

export type TransportOptions = Readonly<{
  maxQueued?: number
  maxPerLane?: number
  reservedControlSlots?: number
  reservedStopSlots?: number
  maxInFlight?: number
  reservedStopInFlight?: number
  maxRetainedPerLane?: number
  maxCorrelations?: number
}>

type Stored = {
  readonly item: TransportInput
  readonly sequence: bigint
  readonly priority: TransportPriority
  readonly method: TransportMethod
  readonly dependsOn: readonly { laneKey: string; sequence: bigint }[]
  readonly fingerprint: string
  readonly arrival: number
  ready: boolean
  claimId: string | null
}
type LaneState = {
  readonly scope: TransportLane
  readonly ownerId: string
  readonly items: Map<bigint, Stored>
  readonly receipts: Map<bigint, Stored>
  readonly identities: Map<string, bigint>
  tail: bigint
  settled: bigint
  lastServed: number
}
type Correlation = { ownerId: string; method: TransportMethod }

const MAX_SEQUENCE = (1n << 64n) - 1n
const directions: readonly TransportDirection[] = [
  "app_to_gateway", "gateway_to_backend", "backend_to_gateway", "gateway_to_app",
]
const methods: readonly TransportMethod[] = [
  "cancel", "queue_draft", "edit_draft", "remove_draft", "confirm_draft", "pause", "send",
  "view_page",
]
const order: readonly TransportPriority[] = ["P0", "P1", "P2", "P3"]
const eventTypes: Record<TransportPriority, readonly string[]> = {
  P0: ["receipt", "error", "stop_activity", "stop_finalization"],
  P1: ["receipt", "error", "draft_queue", "inclusion"],
  P2: ["receipt", "error", "pause_activity"],
  P3: ["receipt", "error", "session_start", "view_page_receipt"],
}
const fail = (operation: string, type: TransportFaultType, message: string): never => {
  throw new PriorityTransportFault(operation, type, message)
}
function id(value: unknown, field: string, operation: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256
      || value.includes("\0"))
    return fail(operation, "invalid_argument", field + " must be a nonempty identifier")
  return value
}
function bound(value: number | undefined, fallback: number, name: string,
  min = 1, max = 1_000_000): number {
  const actual = value ?? fallback
  if (!Number.isSafeInteger(actual) || actual < min || actual > max)
    return fail("create", "invalid_argument", name + " is outside its valid range")
  return actual
}
function decimal(value: unknown, operation: string, allowZero = true): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)
      || value.length > 20)
    return fail(operation, "invalid_sequence", "Sequence is not a canonical uint64 string")
  const parsed = BigInt(value)
  if (parsed > MAX_SEQUENCE || (!allowZero && parsed === 0n))
    return fail(operation, "invalid_sequence", "Sequence is outside uint64 range")
  return parsed
}
function scopeKey(scope: TransportLane, operation: string): string {
  if (!scope || !directions.includes(scope.direction))
    return fail(operation, "invalid_argument", "Unknown hop direction")
  id(scope.streamId, "streamId", operation)
  id(scope.streamEpoch, "streamEpoch", operation)
  return JSON.stringify([scope.direction, scope.streamId, scope.streamEpoch])
}
function baseKey(scope: TransportLane): string {
  return JSON.stringify([scope.direction, scope.streamId])
}
function priorityOf(method: TransportMethod): TransportPriority {
  if (method === "cancel") return "P0"
  if (method === "pause") return "P2"
  if (method === "send" || method === "view_page") return "P3"
  return "P1"
}
function parseObject(bodyJson: string): Record<string, unknown> {
  if (typeof bodyJson !== "string" || bodyJson.length > 1_048_576)
    return fail("enqueue", "invalid_argument", "bodyJson must be a JSON string at most 1 MiB")
  let body: unknown
  try { body = JSON.parse(bodyJson) as unknown }
  catch { return fail("enqueue", "invalid_argument", "bodyJson is not valid JSON") }
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return fail("enqueue", "invalid_argument", "Transport body must be a JSON object")
  return body as Record<string, unknown>
}

export function createPriorityTransport(options: TransportOptions = {}) {
  const maxQueued = bound(options.maxQueued, 1024, "maxQueued", 3)
  const maxPerLane = bound(options.maxPerLane, 256, "maxPerLane")
  const reservedControlSlots = bound(options.reservedControlSlots, Math.min(32, maxQueued - 1),
    "reservedControlSlots", 1, maxQueued - 1)
  const reservedStopSlots = bound(options.reservedStopSlots, Math.min(8, reservedControlSlots),
    "reservedStopSlots", 1, reservedControlSlots)
  const maxInFlight = bound(options.maxInFlight, 4, "maxInFlight", 2)
  const reservedStopInFlight = bound(options.reservedStopInFlight, 1,
    "reservedStopInFlight", 1, maxInFlight - 1)
  const maxRetainedPerLane = bound(options.maxRetainedPerLane, 1024, "maxRetainedPerLane")
  const maxCorrelations = bound(options.maxCorrelations, 4096, "maxCorrelations")
  const lanes = new Map<string, LaneState>()
  const epochs = new Map<string, string>()
  const correlations = new Map<string, Correlation>()
  const claimed = new Map<string, { lane: LaneState; entry: Stored }>()
  let queued = 0
  let arrival = 0
  let grants = 0
  let inFlight = 0
  let nonStopInFlight = 0

  function laneFor(scope: TransportLane, operation: string): LaneState {
    const key = scopeKey(scope, operation)
    const existing = lanes.get(key)
    if (existing) return existing
    if (epochs.has(baseKey(scope)))
      return fail(operation, "epoch_mismatch", "Stream epoch changed within this scheduler")
    return fail(operation, "missing_lane", "Register lane ownership before admission")
  }
  function dependencySatisfied(entry: Stored): boolean {
    for (const dependency of entry.dependsOn) {
      const other = lanes.get(dependency.laneKey)
      if (!other || other.settled < dependency.sequence) return false
    }
    return true
  }

  return {
    registerLane(input: TransportLane & { ownerId: string; settledThrough?: string }) {
      const key = scopeKey(input, "registerLane")
      const ownerId = id(input.ownerId, "ownerId", "registerLane")
      const settledThrough = decimal(input.settledThrough ?? "0", "registerLane")
      const existingEpoch = epochs.get(baseKey(input))
      if (existingEpoch !== undefined && existingEpoch !== input.streamEpoch)
        return fail("registerLane", "epoch_mismatch", "Same stream has another epoch")
      const existing = lanes.get(key)
      if (existing) {
        if (existing.ownerId !== ownerId)
          return fail("registerLane", "owner_mismatch", "Cannot reassign stream owner")
        if (input.settledThrough !== undefined && settledThrough !== existing.settled)
          return fail("registerLane", "invalid_state", "Cannot reset an active cursor")
        return existing.settled.toString()
      }
      const lane: LaneState = {
        scope: { direction: input.direction, streamId: input.streamId,
          streamEpoch: input.streamEpoch },
        ownerId, items: new Map(), receipts: new Map(), identities: new Map(),
        tail: settledThrough, settled: settledThrough, lastServed: 0,
      }
      lanes.set(key, lane)
      epochs.set(baseKey(input), input.streamEpoch)
      return lane.settled.toString()
    },
    /** Only the authenticated composition owner may register authoritative correlation. */
    registerCorrelation(input: { correlationId: string; ownerId: string; method: TransportMethod }) {
      const correlationId = id(input.correlationId, "correlationId", "registerCorrelation")
      const ownerId = id(input.ownerId, "ownerId", "registerCorrelation")
      if (!methods.includes(input.method))
        return fail("registerCorrelation", "unsupported_operation", "Unknown correlated operation")
      const existing = correlations.get(correlationId)
      if (existing) {
        if (existing.ownerId !== ownerId || existing.method !== input.method)
          return fail("registerCorrelation", "duplicate_identity", "Correlation identity changed")
        return
      }
      if (correlations.size >= maxCorrelations)
        return fail("registerCorrelation", "queue_full", "Correlation ledger is full")
      correlations.set(correlationId, { ownerId, method: input.method })
    },
    releaseCorrelation(correlationId: string) {
      id(correlationId, "correlationId", "releaseCorrelation")
      return correlations.delete(correlationId)
    },
    enqueue(input: TransportInput) {
      const lane = laneFor(input, "enqueue")
      const n = decimal(input.sequence, "enqueue", false)
      const messageId = id(input.messageId, "messageId", "enqueue")
      if (input.ownerId !== lane.ownerId)
        return fail("enqueue", "owner_mismatch", "Message does not belong to the lane owner")
      id(input.bodyHash, "bodyHash", "enqueue")
      if (!/^[a-z][a-z0-9_-]*:[a-f0-9]{16,256}$/.test(input.bodyHash))
        return fail("enqueue", "invalid_argument", "bodyHash has invalid digest notation")
      const body = parseObject(input.bodyJson)
      let method: TransportMethod
      if (input.kind === "request") {
        if (!methods.includes(body.method as TransportMethod))
          return fail("enqueue", "unsupported_operation", "Request method has no V1 priority")
        method = body.method as TransportMethod
        if (input.direction !== "app_to_gateway" && input.direction !== "gateway_to_backend")
          return fail("enqueue", "invalid_argument", "Request must travel toward backend")
      } else if (input.kind === "backend_event") {
        if (input.direction !== "backend_to_gateway" && input.direction !== "gateway_to_app")
          return fail("enqueue", "invalid_argument", "Backend event must travel toward app")
        const correlationId = id(input.correlationId, "correlationId", "enqueue")
        const correlation = correlations.get(correlationId)
        if (!correlation)
          return fail("enqueue", "unknown_correlation", "Backend event has no verified correlation")
        if (correlation.ownerId !== lane.ownerId)
          return fail("enqueue", "owner_mismatch", "Correlation belongs to another owner")
        method = correlation.method
        // A Page receipt cannot masquerade as a Send's Session-start event,
        // or vice versa, even though both live in the P3 scheduling tier.
        const eventAllowed = method === "view_page"
          ? body.eventType === "view_page_receipt" || body.eventType === "receipt"
            || body.eventType === "error"
          : body.eventType !== "view_page_receipt"
            && eventTypes[priorityOf(method)].includes(body.eventType as string)
        if (body.requestId !== correlationId || !eventAllowed)
          return fail("enqueue", "invalid_argument", "Event type or requestId does not match correlation")
      } else return fail("enqueue", "invalid_argument", "Unknown transport item kind")
      if (input.dependsOn !== undefined
        && (!Array.isArray(input.dependsOn) || input.dependsOn.length > 64))
        return fail("enqueue", "invalid_argument", "dependsOn must contain at most 64 prerequisites")
      const dependencies: { laneKey: string; sequence: bigint }[] = []
      for (const dependency of input.dependsOn ?? []) {
        const other = laneFor(dependency, "enqueue")
        if (other.ownerId !== lane.ownerId)
          return fail("enqueue", "owner_mismatch", "Causal dependency crosses owners")
        const prerequisite = decimal(dependency.sequence, "enqueue", false)
        if (other === lane && prerequisite >= n)
          return fail("enqueue", "causal_cycle", "A message cannot depend on itself or a later same-lane message")
        const dependencyKey = scopeKey(dependency, "enqueue")
        if (!dependencies.some(item => item.laneKey === dependencyKey && item.sequence === prerequisite))
          dependencies.push({ laneKey: dependencyKey, sequence: prerequisite })
      }
      dependencies.sort((a, b) =>
        a.laneKey.localeCompare(b.laneKey) || (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0))
      const fingerprint = JSON.stringify([input.kind, input.ownerId, input.bodyJson,
        input.bodyHash, input.kind === "backend_event" ? input.correlationId : null,
        dependencies.map(value => [value.laneKey, value.sequence.toString()])])
      const oldId = lane.identities.get(messageId)
      if (oldId !== undefined && oldId !== n)
        return fail("enqueue", "duplicate_identity", "Message ID reused for another sequence")
      const stored = lane.items.get(n) ?? lane.receipts.get(n)
      if (stored) {
        if (stored.item.messageId !== messageId || stored.fingerprint !== fingerprint)
          return fail("enqueue", "body_mismatch", "Sequence identity or packet content changed")
        return { status: "duplicate" as const, priority: stored.priority, sequence: n.toString() }
      }
      if (n <= lane.settled)
        return fail("enqueue", "receipt_unavailable", "Old sequence is outside retained receipts")
      if (lane.tail === MAX_SEQUENCE)
        return fail("enqueue", "sequence_exhausted", "Lane sequence is exhausted")
      if (n !== lane.tail + 1n)
        return fail("enqueue", "sequence_gap", "Enqueue only the next contiguous lane sequence")
      const priority = priorityOf(method)
      if (lane.items.size >= maxPerLane)
        return fail("enqueue", "lane_full", "Per-lane capacity reached")
      const capacity = priority === "P0" ? maxQueued :
        priority === "P3" ? maxQueued - reservedControlSlots :
          maxQueued - reservedStopSlots
      if (queued >= capacity)
        return fail("enqueue", "queue_full", "Transport capacity reserved for higher priority")
      const entry: Stored = {
        item: { ...input, dependsOn: input.dependsOn?.map(d => ({ ...d })) },
        sequence: n, priority, method, dependsOn: dependencies, fingerprint,
        ready: false, claimId: null, arrival: ++arrival,
      }
      // Detect known cross-lane dependency cycles before mutating the queue.
      const targetKey = scopeKey(input, "enqueue") + "#" + n.toString()
      const visited = new Set<string>()
      const open = [...entry.dependsOn]
      while (open.length) {
        const node = open.pop()!
        const key = node.laneKey + "#" + node.sequence.toString()
        if (key === targetKey)
          return fail("enqueue", "causal_cycle", "Dependencies contain a causal cycle")
        if (visited.has(key)) continue
        visited.add(key)
        const next = lanes.get(node.laneKey)?.items.get(node.sequence)
        if (next) open.push(...next.dependsOn)
      }
      lane.items.set(n, entry)
      lane.identities.set(messageId, n)
      lane.tail = n
      queued++
      return { status: "accepted" as const, priority, sequence: n.toString() }
    },
    /** Call only after auth, owner validation and durable admission. */
    markReady(scope: TransportDependency) {
      const lane = laneFor(scope, "markReady")
      const n = decimal(scope.sequence, "markReady", false)
      const entry = lane.items.get(n)
      if (!entry) return fail("markReady", "invalid_state", "No pending message at sequence")
      entry.ready = true
      return entry.claimId === null
    },
    claimNext(direction?: TransportDirection): TransportClaim | null {
      if (direction !== undefined && !directions.includes(direction))
        return fail("claimNext", "invalid_argument", "Unknown hop direction")
      if (inFlight >= maxInFlight) return null
      let chosen: { lane: LaneState; entry: Stored } | null = null
      for (const lane of lanes.values()) {
        if (direction && lane.scope.direction !== direction) continue
        const entry = lane.items.get(lane.settled + 1n)
        if (!entry || !entry.ready || entry.claimId !== null || !dependencySatisfied(entry))
          continue
        if (entry.priority !== "P0" && nonStopInFlight >= maxInFlight - reservedStopInFlight)
          continue
        if (!chosen || order.indexOf(entry.priority) < order.indexOf(chosen.entry.priority)
          || (entry.priority === chosen.entry.priority &&
            (lane.lastServed < chosen.lane.lastServed ||
              (lane.lastServed === chosen.lane.lastServed && entry.arrival < chosen.entry.arrival))))
          chosen = { lane, entry }
      }
      if (!chosen) return null
      const { lane, entry } = chosen
      const claimId = "claim-" + (++grants).toString()
      entry.claimId = claimId
      lane.lastServed = grants
      claimed.set(claimId, { lane, entry })
      inFlight++
      if (entry.priority !== "P0") nonStopInFlight++
      return {
        ...lane.scope, claimId, sequence: entry.sequence.toString(),
        messageId: entry.item.messageId, ownerId: entry.item.ownerId,
        bodyJson: entry.item.bodyJson, bodyHash: entry.item.bodyHash,
        kind: entry.item.kind, priority: entry.priority, method: entry.method,
      }
    },
    /** Called only after an authoritative, durable delivered/rejected receipt. */
    settle(claimId: string, outcome: "delivered" | "rejected") {
      id(claimId, "claimId", "settle")
      if (outcome !== "delivered" && outcome !== "rejected")
        return fail("settle", "invalid_argument", "Settlement outcome is invalid")
      const claim = claimed.get(claimId)
      if (!claim)
        return fail("settle", "invalid_state", "Claim is not active; no implicit resend")
      const { lane, entry } = claim
      if (entry.sequence !== lane.settled + 1n || entry.claimId !== claimId)
        return fail("settle", "invalid_state", "Lane head or claim identity changed")
      lane.items.delete(entry.sequence)
      lane.receipts.set(entry.sequence, entry)
      lane.settled = entry.sequence
      while (lane.receipts.size > maxRetainedPerLane) {
        const oldest = lane.receipts.keys().next().value as bigint
        const removed = lane.receipts.get(oldest)!
        lane.receipts.delete(oldest)
        lane.identities.delete(removed.item.messageId)
      }
      claimed.delete(claimId)
      inFlight--
      if (entry.priority !== "P0") nonStopInFlight--
      queued--
      return { outcome, settledThrough: lane.settled.toString() }
    },
    cursor(scope: TransportLane) {
      const lane = laneFor(scope, "cursor")
      return {
        settledThrough: lane.settled.toString(), nextExpected: (lane.tail + 1n).toString(),
        pending: lane.items.size,
      }
    },
    stats() { return { queued, inFlight, lanes: lanes.size, correlations: correlations.size } },
  }
}
