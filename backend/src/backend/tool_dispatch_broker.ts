import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"

/** Root transports a native-approved call to the Chat Workspace backend via
 * localhost HTTP. Root MUST NOT execute it or reshape its original result. */
export type DispatchJob = {
  id: string
  conversationId: string
  sendId: string
  turnId: string
  toolIndex: string
  toolCall: { id: string; function: { name: string; arguments: string } }
  trustedUnsandboxed: boolean
  approvedChildren: number[]
  /** Confirmed Host approvals only; never copied from provider arguments. */
  approvedWritePaths: string[]
  /** Trusted Host-controlled extension outcome. The same Workspace resident
   * authors its original EventPort result and returns it through Root HTTP.
   * Never parsed from a model tool argument. */
  hostOutcome?: { value: unknown; error: ToolFailure | null }
  /** Exact private native Hub request. HTTP only transports this opaque
   * packet; Root never changes the provider call or its tool arguments. */
  nativePacket?: unknown
}
/** Every HTTP result is correlated against all native tool coordinates. The
 * opaque job ID alone is never authority to complete an unrelated Session. */
export type DispatchRoute = {
  conversationId: string
  sendId: string
  turnId: string
  toolIndex: string
  toolCallId: string
}
export type DispatchClose = { kind: "close"; id: string; conversationId: string; sendId: string }
/** Start and await a resident before Session issues its first model Request. */
export type DispatchStart = {
  kind: "start"; id: string; conversationId: string; sendId: string
}
export type RawToolResult = {
  tool_call: unknown
  result_message: { role: "tool"; tool_call_id: string; content: unknown; [key: string]: unknown }
}
export type ToolFailure = {
  source: string; operation: string; type: string; message: string
  data: unknown[]; causes: ToolFailure[]
}
/** The original native dispatcher result OR its original six-field error.
 * Neither Root nor the HTTP transport may convert one into the other. */
export type DispatchOutcome =
  | { value: RawToolResult; error: null }
  | { value: null; error: ToolFailure }
export type ToolDispatchEvent = {
  package: string
  level: "trace" | "debug" | "info" | "warning" | "error" | "critical"
  type: string
  references: Array<{ type: string; value: string }>
  data: unknown
}
type Pending = {
  job: DispatchJob
  resolve(result: DispatchOutcome): void
  reject(cause: unknown): void
  signal: AbortSignal
  abort(): void
  delivered: boolean
  onEvent?: (event: ToolDispatchEvent) => void
}
type PendingStart = {
  job: DispatchStart
  resolve(): void
  reject(cause: unknown): void
  signal: AbortSignal
  abort(): void
  delivered: boolean
  timeout: ReturnType<typeof setTimeout>
}
const fail = (operation: string, message: string, data: unknown[] = []) =>
  ({ source: "backend", operation, type: "validation_error", message, data, causes: [] })
const nativeError = (value: unknown, depth = 0): value is ToolFailure => {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 16
    || Object.keys(value).length !== 6) return false
  const item = value as Partial<ToolFailure>
  return typeof item.source === "string" && typeof item.operation === "string"
    && typeof item.type === "string" && typeof item.message === "string"
    && Array.isArray(item.data) && Array.isArray(item.causes)
    && item.causes.every(cause => nativeError(cause, depth + 1))
}

export function createToolDispatchBroker({ startTimeoutMs = 60_000 }: {
  startTimeoutMs?: number
} = {}) {
  if (!Number.isSafeInteger(startTimeoutMs) || startTimeoutMs < 1 || startTimeoutMs > 300_000)
    throw fail("tool_dispatch_start", "Invalid pre-model Dispatcher readiness timeout")
  const tasks = new Map<string, Pending>()
  const activeSlots = new Map<string, string>()
  const activeCalls = new Map<string, string>()
  // A single provider call ID may run at most once within its owning Send,
  // including after its first result or cancellation. A late HTTP replay
  // cannot cause side effects a second time.
  const issuedCalls = new Map<string, Set<string>>()
  const starts = new Map<string, PendingStart>()
  const sessions = new Set<string>()
  const queued: Array<string | DispatchClose | DispatchStart> = []
  const keyOf = (conversationId: string, sendId: string) => JSON.stringify([conversationId, sendId])
  const slotOf = (job: Pick<DispatchJob, "conversationId" | "sendId" | "turnId" | "toolIndex" | "toolCall">) =>
    JSON.stringify([job.conversationId, job.sendId, job.turnId, job.toolIndex, job.toolCall.id])
  const callOf = (job: Pick<DispatchJob, "conversationId" | "sendId" | "toolCall">) =>
    JSON.stringify([job.conversationId, job.sendId, job.toolCall.id])
  let wake: (() => void) | undefined
  let closed = false
  const remove = (task: Pending) => {
    tasks.delete(task.job.id)
    if (activeSlots.get(slotOf(task.job)) === task.job.id) activeSlots.delete(slotOf(task.job))
    if (activeCalls.get(callOf(task.job)) === task.job.id) activeCalls.delete(callOf(task.job))
    task.signal.removeEventListener("abort", task.abort)
  }
  const requireRoute = (operation: string, job: DispatchJob, route: DispatchRoute) => {
    if (!route || route.conversationId !== job.conversationId || route.sendId !== job.sendId
      || route.turnId !== job.turnId || route.toolIndex !== job.toolIndex
      || route.toolCallId !== job.toolCall.id)
      throw fail(operation, "Tool result route does not match the pending Session call",
        [{ id: job.id, conversationId: job.conversationId, sendId: job.sendId,
          turnId: job.turnId, toolIndex: job.toolIndex, toolCallId: job.toolCall.id }])
  }
  const removeStart = (task: PendingStart) => {
    starts.delete(task.job.id)
    clearTimeout(task.timeout)
    task.signal.removeEventListener("abort", task.abort)
  }
  const next = async (waitMs: number | null = 10_000): Promise<DispatchJob | DispatchStart | DispatchClose | null> => {
    if (closed) return null
    const drain = () => {
      for (;;) {
        const queuedItem = queued.shift()
        if (!queuedItem) return null
        if (typeof queuedItem !== "string") {
          if (queuedItem.kind === "start") {
            const pending = starts.get(queuedItem.id)
            if (!pending || pending.delivered) continue
            pending.delivered = true
          }
          return queuedItem
        }
        const task = tasks.get(queuedItem)
        if (!task || task.delivered) continue
        task.delivered = true
        return structuredClone(task.job)
      }
    }
    let job = drain()
    if (job) return job
    // One waiter at a time. A second worker cannot steal an already
    // delivered call and accidentally execute a side-effect twice.
    await new Promise<void>(resolve => {
      if (wake) { resolve(); return }
      let finished = false
      const settle = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        if (wake === settle) wake = undefined
        resolve()
      }
      const timer = waitMs === null ? undefined : setTimeout(settle, Math.min(Math.max(waitMs, 0), 10_000))
      wake = settle
    })
    job = drain()
    return job
  }
  const prepare = (conversationId: string, sendId: string,
    signal: AbortSignal): Promise<void> => {
    if (closed || signal.aborted)
      return Promise.reject(fail("tool_dispatch_start", "Dispatcher broker was closed or cancelled"))
    const key = keyOf(conversationId, sendId)
    if (sessions.has(key) || [...starts.values()].some(item =>
      keyOf(item.job.conversationId, item.job.sendId) === key))
      return Promise.reject(fail("tool_dispatch_start", "Dispatcher already prepared for this Send"))
    return new Promise<void>((resolve, reject) => {
      const job: DispatchStart = { kind: "start", id: randomUUID(), conversationId, sendId }
      const abandon = (message: string, type: "cancelled" | "dependency_error") => {
        const pending = starts.get(job.id)
        if (!pending) return
        removeStart(pending)
        // Startup may already be running inside Workspace. Always send a
        // matching close; a late ACK cannot make an abandoned Send usable.
        queued.push({ kind: "close", id: randomUUID(), conversationId, sendId })
        wake?.()
        reject({ source: "backend", operation: "tool_dispatch_start", type, message,
          data: [{ conversationId, sendId, startId: job.id }], causes: [] })
      }
      const abort = () => {
        abandon("Dispatcher start was cancelled", "cancelled")
      }
      const timeout = setTimeout(() => abandon(
        "Chat Workspace Tool Dispatcher did not confirm readiness before the model Request",
        "dependency_error"), startTimeoutMs)
      starts.set(job.id, { job, resolve, reject, signal, abort, delivered: false, timeout })
      signal.addEventListener("abort", abort, { once: true })
      queued.push(job)
      wake?.()
    })
  }
  const started = (id: string, outcome: unknown): boolean => {
    const pending = starts.get(id)
    if (!pending || !pending.delivered)
      throw fail("tool_dispatch_start", "Unknown, stale or unissued dispatcher start", [{ id }])
    if (!outcome || typeof outcome !== "object"
      || Object.keys(outcome).length !== 2
      || !Object.hasOwn(outcome, "value") || !Object.hasOwn(outcome, "error"))
      throw fail("tool_dispatch_start", "Invalid dispatcher ready acknowledgement")
    const result = outcome as { value: unknown; error: unknown }
    if (result.error === null && (result.value !== true))
      throw fail("tool_dispatch_start", "Dispatcher did not confirm readiness")
    if (result.error !== null && !nativeError(result.error))
      throw fail("tool_dispatch_start", "Invalid original dispatcher start error")
    removeStart(pending)
    if (result.error !== null) pending.reject(result.error)
    else {
      sessions.add(keyOf(pending.job.conversationId, pending.job.sendId))
      pending.resolve()
    }
    return true
  }
  const dispatch = (payload: Omit<DispatchJob, "id">, signal: AbortSignal,
    onEvent?: (event: ToolDispatchEvent) => void): Promise<DispatchOutcome> => {
    if (closed) return Promise.reject(fail("tool_dispatch", "Tool dispatcher broker is closed"))
    if (signal.aborted) return Promise.reject(fail("tool_dispatch", "Tool dispatch was cancelled"))
    if (!sessions.has(keyOf(payload.conversationId, payload.sendId)))
      return Promise.reject(fail("tool_dispatch", "Resident was not started before the model Request"))
    if (![payload.conversationId, payload.sendId, payload.turnId, payload.toolIndex].every(value =>
      typeof value === "string" && value.length > 0 && value.length <= 256)
      || !/^[1-9][0-9]*$/.test(payload.turnId)
      || !/^(0|[1-9][0-9]*)$/.test(payload.toolIndex)
      || !payload.toolCall || typeof payload.toolCall.id !== "string" || !payload.toolCall.id
      || typeof payload.toolCall.function?.name !== "string" || !payload.toolCall.function.name
      || typeof payload.toolCall.function.arguments !== "string")
      return Promise.reject(fail("tool_dispatch", "Invalid native tool call routing identity"))
    if (activeSlots.has(slotOf(payload)) || activeCalls.has(callOf(payload))
      || issuedCalls.get(keyOf(payload.conversationId, payload.sendId))?.has(payload.toolCall.id))
      return Promise.reject(fail("tool_dispatch", "Native tool call identity was already issued for this Send",
        [{ conversationId: payload.conversationId, sendId: payload.sendId,
          turnId: payload.turnId, toolIndex: payload.toolIndex, toolCallId: payload.toolCall.id }]))
    if (!Array.isArray(payload.approvedWritePaths)
      || payload.approvedWritePaths.some(path => typeof path !== "string" || !isAbsolute(path)
        || path.includes("\0")))
      return Promise.reject(fail("tool_dispatch", "Invalid trusted workspace permission grants"))
    if (payload.hostOutcome !== undefined && (!payload.hostOutcome
      || typeof payload.hostOutcome !== "object"
      || !Object.hasOwn(payload.hostOutcome, "value")
      || !Object.hasOwn(payload.hostOutcome, "error")
      || payload.hostOutcome.error !== null && !nativeError(payload.hostOutcome.error)))
      return Promise.reject(fail("tool_dispatch", "Invalid trusted Host-only result envelope"))
    return new Promise<DispatchOutcome>((resolve, reject) => {
      const job = { ...payload, id: randomUUID() }
      const abort = () => {
        remove(task)
        reject(fail("tool_dispatch", "Tool dispatch was cancelled", [{ id: job.id }]))
      }
      const task: Pending = { job, resolve, reject, signal, abort, delivered: false, onEvent }
      tasks.set(job.id, task)
      const sendKey = keyOf(job.conversationId, job.sendId)
      let issued = issuedCalls.get(sendKey)
      if (!issued) { issued = new Set(); issuedCalls.set(sendKey, issued) }
      issued.add(job.toolCall.id)
      activeSlots.set(slotOf(job), job.id)
      activeCalls.set(callOf(job), job.id)
      signal.addEventListener("abort", abort, { once: true })
      queued.push(job.id)
      wake?.()
    })
  }
  const submit = (id: string, route: DispatchRoute, result: unknown): boolean => {
    const task = tasks.get(id)
    if (!task || !task.delivered)
      throw fail("tool_dispatch_result", "Unknown, stale or undelivered tool result", [{ id }])
    requireRoute("tool_dispatch_result", task.job, route)
    const packet = result as DispatchOutcome
    if (!packet || typeof packet !== "object"
      || Object.keys(packet).length !== 2 || !Object.hasOwn(packet, "value")
      || !Object.hasOwn(packet, "error"))
      throw fail("tool_dispatch_result", "Missing native value/error envelope", [{ id }])
    if (packet.error === null) {
      const raw = packet.value
      if (!raw || typeof raw !== "object" || !isDeepStrictEqual(raw.tool_call, task.job.toolCall)
        || !raw.result_message || typeof raw.result_message !== "object"
        || raw.result_message.role !== "tool"
        || raw.result_message.tool_call_id !== task.job.toolCall.id
        || !Object.hasOwn(raw.result_message, "content"))
        throw fail("tool_dispatch_result", "Result differs from the original approved provider tool call",
          [{ id, toolCallId: task.job.toolCall.id }])
    } else if (packet.value !== null || !nativeError(packet.error))
      throw fail("tool_dispatch_result", "Original native error must retain six fields", [{ id }])
    // The Session C++ owner emits its original EventPort tool_result when it
    // consumes this raw result. Root must not manufacture or require a second
    // synthetic EventPort publication from Chat Workspace.
    remove(task)
    task.resolve(packet)
    return true
  }
  const submitEvent = (id: string, route: DispatchRoute, event: ToolDispatchEvent): boolean => {
    const task = tasks.get(id)
    if (!task || !task.delivered)
      throw fail("tool_dispatch_event", "Unknown, stale or undelivered tool event", [{ id }])
    requireRoute("tool_dispatch_event", task.job, route)
    if (!event || typeof event.package !== "string" || typeof event.type !== "string"
      || !Array.isArray(event.references))
      throw fail("tool_dispatch_event", "Invalid native tool event")
    if (event.type === "tool_result") {
      // A legacy Workspace may still send this advisory event before its raw
      // result. Acknowledge without forwarding: only C++ owns publication of
      // EventPort tool_result, so it cannot be duplicated or forged here.
      return true
    }
    task.onEvent?.(event)
    return true
  }
  /** Used for native progress frames. The EventPort payload remains unparsed
   * and is delivered by native Session after five-part correlation succeeds. */
  const assertPending = (id: string, route: DispatchRoute): true => {
    const task = tasks.get(id)
    if (!task || !task.delivered)
      throw fail("tool_dispatch_event", "Unknown, stale or undelivered tool event", [{ id }])
    requireRoute("tool_dispatch_event", task.job, route)
    return true
  }
  const finish = (conversationId: string, sendId: string) => {
    if (closed) return
    const key = keyOf(conversationId, sendId)
    const started = sessions.delete(key)
    issuedCalls.delete(key)
    let wasStarting = false
    // Native Send finalization cancels every outstanding tool, including one
    // delivered to a Workspace that disconnects without returning a result.
    for (const task of [...tasks.values()]) {
      if (keyOf(task.job.conversationId, task.job.sendId) !== key) continue
      remove(task)
      task.reject(fail("tool_dispatch", "Session ended before tool result", [{ id: task.job.id }]))
    }
    for (const task of [...starts.values()]) {
      if (keyOf(task.job.conversationId, task.job.sendId) !== key) continue
      wasStarting = true
      removeStart(task)
      task.reject(fail("tool_dispatch_start", "Session ended before dispatcher readiness",
        [{ id: task.job.id }]))
    }
    if (started || wasStarting) {
      queued.push({ kind: "close", id: randomUUID(), conversationId, sendId })
      wake?.()
    }
  }
  const close = () => {
    if (closed) return
    closed = true
    wake?.()
    for (const task of tasks.values()) {
      remove(task)
      task.reject(fail("tool_dispatch", "Tool dispatcher broker closed", [{ id: task.job.id }]))
    }
    for (const task of starts.values()) {
      removeStart(task)
      task.reject(fail("tool_dispatch_start", "Dispatcher broker closed", [{ id: task.job.id }]))
    }
    starts.clear()
    sessions.clear()
    issuedCalls.clear()
    queued.length = 0
  }
  return { prepare, started, dispatch, next, submit, submitEvent, assertPending, finish, close }
}
