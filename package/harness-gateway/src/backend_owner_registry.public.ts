/**
 * V1 SINGLE-PROCESS admission/owner policy. The future durable Gateway owner
 * store owns this state; this module never claims cross-process leases.
 *
 * Important: a reservation already owns the Session/backend binding. Backend
 * ACK loss must NOT cause a different backend to be selected for the same
 * Session. Only a definitive rejection or verified finalization releases it.
 */
export type BackendReadiness = "ready" | "draining" | "unavailable"
export type BackendDefinition = Readonly<{
  backendId: string
  maxUsers: number
  maxSessions?: number
  readiness?: BackendReadiness
}>
export type SessionIdentity = Readonly<{
  userId: string
  conversationId: string
  sessionId: string
  requestId: string
}>
export type RunningSessionIdentity = Readonly<Omit<SessionIdentity, "requestId">>
export type OwnerRecord = SessionIdentity & Readonly<{
  backendId: string
  generation: string
  state: "reserved" | "admitted" | "unresolved"
}>
export type OwnerFaultCode =
  | "invalid_argument" | "unknown_backend" | "backend_unavailable"
  | "capacity_exhausted" | "conversation_busy" | "identity_mismatch"
  | "request_conflict" | "unknown_session" | "invalid_state"
  | "unresolved_session"

export class BackendOwnerFault extends Error {
  readonly source = "gateway_backend_owner"
  readonly data: readonly unknown[]
  readonly causes: readonly never[] = []
  constructor(readonly operation: string, readonly type: OwnerFaultCode, message: string,
    details: readonly unknown[] = []) {
    super(message)
    this.name = "BackendOwnerFault"
    this.data = details
  }
}
function reject(operation: string, type: OwnerFaultCode, message: string): never {
  throw new BackendOwnerFault(operation, type, message)
}
function identifier(operation: string, input: unknown, name: string): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 128
    || input.includes("\0")) return reject(operation, "invalid_argument", name + " is invalid")
  return input
}
function integer(operation: string, input: unknown, name: string): number {
  if (!Number.isSafeInteger(input) || (input as number) < 1 || (input as number) > 1_000_000)
    return reject(operation, "invalid_argument", name + " must be between 1 and 1000000")
  return input as number
}
function identity(operation: string, input: SessionIdentity): SessionIdentity {
  if (!input || typeof input !== "object")
    return reject(operation, "invalid_argument", "Session identity is required")
  for (const key of ["userId", "conversationId", "sessionId", "requestId"] as const)
    identifier(operation, input[key], key)
  return { userId: input.userId, conversationId: input.conversationId,
    sessionId: input.sessionId, requestId: input.requestId }
}
type MutableRecord = {
  input: SessionIdentity
  backendId: string
  generation: string
  state: OwnerRecord["state"]
}
type BackendState = {
  backendId: string
  maxUsers: number
  maxSessions: number
  readiness: BackendReadiness
}
const key = (...values: string[]) => JSON.stringify(values)

/**
 * The caller must be an authenticated SINGLE Gateway owner; this function
 * performs synchronous atomic admission within one JavaScript process.
 * There is no automatic failover, process resurrection, or persistence.
 */
export function createBackendOwnerRegistry(config: readonly BackendDefinition[]) {
  if (!Array.isArray(config) || config.length === 0)
    return reject("create", "invalid_argument", "At least one backend is required")
  const backends = new Map<string, BackendState>()
  for (const entry of config) {
    const backendId = identifier("create", entry?.backendId, "backendId")
    const maxUsers = integer("create", entry.maxUsers, "maxUsers")
    const maxSessions = entry.maxSessions === undefined ? 1_000_000
      : integer("create", entry.maxSessions, "maxSessions")
    const readiness = entry.readiness ?? "ready"
    if (!["ready", "draining", "unavailable"].includes(readiness))
      return reject("create", "invalid_argument", "Invalid backend readiness")
    if (backends.has(backendId))
      return reject("create", "invalid_argument", "Duplicate backend identity")
    backends.set(backendId, { backendId, maxUsers, maxSessions, readiness })
  }
  const reservations = new Map<string, MutableRecord>()
  const requestIndex = new Map<string, string>()
  const generations = new Map<string, bigint>()
  const activeFor = (backendId: string) =>
    [...reservations.values()].filter(record => record.backendId === backendId)
  const activeUsers = (backendId: string) =>
    new Set(activeFor(backendId).map(record => record.input.userId))
  const existingSession = (input: SessionIdentity) =>
    reservations.get(key(input.userId, input.sessionId))
  function stored(operation: string, input: SessionIdentity): MutableRecord {
    const checked = identity(operation, input)
    const result = existingSession(checked)
    if (!result) return reject(operation, "unknown_session", "No matching owned Session")
    if (result.input.conversationId !== checked.conversationId
      || result.input.requestId !== checked.requestId)
      return reject(operation, "identity_mismatch", "Session identity changed")
    return result
  }
  function bySession(operation: string, input: RunningSessionIdentity): MutableRecord {
    if (!input || typeof input !== "object")
      return reject(operation, "invalid_argument", "Session identity required")
    const userId = identifier(operation, input.userId, "userId")
    const conversationId = identifier(operation, input.conversationId, "conversationId")
    const sessionId = identifier(operation, input.sessionId, "sessionId")
    const result = reservations.get(key(userId, sessionId))
    if (!result) return reject(operation, "unknown_session", "Session owner is unknown")
    if (result.input.conversationId !== conversationId)
      return reject(operation, "identity_mismatch", "Session belongs to another conversation")
    return result
  }
  const publicRecord = (record: MutableRecord): OwnerRecord =>
    ({ ...record.input, backendId: record.backendId,
      generation: record.generation, state: record.state })

  return {
    /** Only request admission is load-balanced; running Sessions stay pinned. */
    reserve(input: SessionIdentity): OwnerRecord {
      const checked = identity("reserve", input)
      const previous = existingSession(checked)
      if (previous) {
        if (previous.input.requestId !== checked.requestId
          || previous.input.conversationId !== checked.conversationId)
          return reject("reserve", "identity_mismatch", "An existing Session changed identity")
        return publicRecord(previous)
      }
      const requestKey = key(checked.userId, checked.requestId)
      if (requestIndex.has(requestKey))
        return reject("reserve", "request_conflict", "Request ID belongs to another Session")
      for (const record of reservations.values()) {
        if (record.input.conversationId === checked.conversationId
          && record.input.userId === checked.userId)
          return reject("reserve", "conversation_busy",
            "Another Session already owns this conversation")
      }
      const sameUser = [...reservations.values()]
        .find(record => record.input.userId === checked.userId)
      const candidates = sameUser
        ? [backends.get(sameUser.backendId)!]
        : [...backends.values()]
      let selected: BackendState | undefined
      for (const backend of candidates) {
        if (backend.readiness !== "ready") continue
        const sessions = activeFor(backend.backendId)
        const users = activeUsers(backend.backendId)
        if (sessions.length >= backend.maxSessions) continue
        if (!users.has(checked.userId) && users.size >= backend.maxUsers) continue
        if (!selected) { selected = backend; continue }
        const selectedUsers = activeUsers(selected.backendId).size
        // Normalized user load; deterministic tie-break uses session count/ID.
        const left = users.size * selected.maxUsers
        const right = selectedUsers * backend.maxUsers
        if (left < right || left === right && (sessions.length < activeFor(selected.backendId).length
          || sessions.length === activeFor(selected.backendId).length
            && backend.backendId < selected.backendId))
          selected = backend
      }
      if (!selected)
        return reject("reserve", "capacity_exhausted",
          sameUser ? "Pinned user backend cannot admit another Session"
            : "No ready backend has free capacity")
      const generationKey = key(checked.userId, checked.conversationId)
      const generation = (generations.get(generationKey) ?? 0n) + 1n
      const record: MutableRecord = {
        input: checked, backendId: selected.backendId,
        generation: generation.toString(), state: "reserved",
      }
      generations.set(generationKey, generation)
      reservations.set(key(checked.userId, checked.sessionId), record)
      requestIndex.set(requestKey, key(checked.userId, checked.sessionId))
      return publicRecord(record)
    },
    /** Must be called only after a definitive backend admission receipt. */
    markAdmitted(input: SessionIdentity, proof: { accepted: true; backendId: string;
      generation: string }): OwnerRecord {
      const record = stored("mark_admitted", input)
      if (!proof || proof.accepted !== true || proof.backendId !== record.backendId
        || proof.generation !== record.generation)
        return reject("mark_admitted", "invalid_state", "Backend admission proof mismatch")
      if (record.state === "unresolved")
        return reject("mark_admitted", "unresolved_session", "Session requires manual reconciliation")
      record.state = "admitted"
      return publicRecord(record)
    },
    /** The backend's definitive rejection releases a reservation; lost ACK does not. */
    rejectReservation(input: SessionIdentity, proof: { definitivelyRejected: true }): boolean {
      const record = stored("reject_reservation", input)
      if (proof?.definitivelyRejected !== true || record.state !== "reserved")
        return reject("reject_reservation", "invalid_state",
          "Only a definitively rejected reservation can be released")
      reservations.delete(key(record.input.userId, record.input.sessionId))
      requestIndex.delete(key(record.input.userId, record.input.requestId))
      return true
    },
    /** Require durable finalization before releasing backend/user lease. */
    releaseFinalized(input: SessionIdentity, proof: {
      backendFinalized: true; persistenceCommitted: true; generation: string
    }): boolean {
      const record = stored("release_finalized", input)
      if (proof?.backendFinalized !== true || proof.persistenceCommitted !== true
        || proof.generation !== record.generation)
        return reject("release_finalized", "invalid_state",
          "Authoritative backend finalization and persistence proof required")
      if (record.state === "reserved")
        return reject("release_finalized", "invalid_state", "Unadmitted Session cannot finalize")
      reservations.delete(key(record.input.userId, record.input.sessionId))
      requestIndex.delete(key(record.input.userId, record.input.requestId))
      return true
    },
    /**
     * Backend death is fail-fast: keep every reserved/admitted Session pinned
     * but unresolved, even when the backend later becomes ready.
     */
    setReadiness(backendId: string, readiness: BackendReadiness): void {
      identifier("set_readiness", backendId, "backendId")
      const backend = backends.get(backendId)
      if (!backend) return reject("set_readiness", "unknown_backend", "Unknown backend")
      if (!["ready", "draining", "unavailable"].includes(readiness))
        return reject("set_readiness", "invalid_argument", "Invalid readiness state")
      backend.readiness = readiness
      if (readiness === "unavailable")
        for (const record of reservations.values())
          if (record.backendId === backendId) record.state = "unresolved"
    },
    /** Inspect owner without forwarding; used to display exact failure. */
    find(input: SessionIdentity): OwnerRecord {
      return publicRecord(stored("find", input))
    },
    /** Control commands must NEVER select a new backend on load/failure. */
    routeActive(input: RunningSessionIdentity): OwnerRecord {
      const record = bySession("route_active", input)
      if (record.state === "unresolved")
        return reject("route_active", "unresolved_session",
          "Owner is unresolved; do not retry or fail over")
      if (record.state !== "admitted")
        return reject("route_active", "invalid_state", "Session has not been accepted by backend")
      if (backends.get(record.backendId)?.readiness === "unavailable")
        return reject("route_active", "backend_unavailable", "Session owner backend unavailable")
      return publicRecord(record)
    },
    stats() {
      return [...backends.values()].sort((a, b) => a.backendId.localeCompare(b.backendId))
        .map(backend => ({ ...backend,
          activeUsers: activeUsers(backend.backendId).size,
          activeSessions: activeFor(backend.backendId).length }))
    },
    sessions(): readonly OwnerRecord[] {
      return [...reservations.values()].map(publicRecord)
    },
  }
}
