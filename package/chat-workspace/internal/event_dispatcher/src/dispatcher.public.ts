import { createHash } from "node:crypto"
import { normalize_error } from "@hh/error-contract"
import type { HHError } from "@hh/error-contract"
import { createToolStatusParser, object, stepLifecycle, uint64 } from "../../../lib/tool_status/dist/tool_status.public.js"
import type { LifecycleRow, NativeCommand, ObjectValue, ResultView, ToolSnapshot, ToolResult } from "../../../lib/tool_status/dist/tool_status.public.js"
import { createSessionEventQueue } from "./event_buffer.public.js"
export { createSessionEventQueue } from "./event_buffer.public.js"

export type ToolRow = { type: "tool"; id: string; name: string; callId: string; payload: ObjectValue;
  lifecycle: { status: "running" | "completed"; startedAtMs: number; finishedAtMs?: number } }
export type DatabaseHandle = { invoke(name: string, input: ObjectValue): Promise<{ value: unknown; error: unknown }> }
export type TerminalFrame = NativeCommand & { kind: "output" | "completed"; bytesBase64: string }
export type TerminalInbox = {
  readBatch(conversationId: string): Promise<{ streamId: string; after: number; through: number; frames: TerminalFrame[] }>
  ack(conversationId: string, cursor: number): Promise<void>
  subscribe?(listener: (conversationId: string) => void): () => void
}
export type DispatcherOptions = {
  document: unknown
  database: DatabaseHandle
  /** Trusted Host metadata lookup, always called with the event's owner. */
  locateConversation(conversationId: string): { directory: string; file: string }
  protocolRegistryPath?: string
  ui?: {
    /** Return null for an unopened conversation. Never infer the owner from selection. */
    bufferFor(conversationId: string): { snapshot(): readonly unknown[]; update(id: string, row: ToolRow): unknown } | null
    /** Optional live-page producer. Result/PTY updates NEVER insert missing rows. */
    onToolReady?(conversationId: string, row: ToolRow): void
  }
  onError?(error: HHError, conversationId?: string): void
  /** Host notification for a stalled/recovered durable event lane, not a transport ACK. */
  onPersistence?(conversationId: string, pending: number, failure: HHError | null): void
  /** Legacy option, retained for callers; projection always follows native RAM. */
  liveProjection?: boolean
  /** Time without a durable cursor advance before showing a nonterminal DB backlog warning. */
  persistenceStallMs?: number
  /** Maximum unsaved Session events and PTY frames per conversation. */
  maxPendingDeliveries?: number
  now?(): number
  /** Disable wake-driven processing when a caller explicitly owns the pump. */
  autoDispatch?: boolean
}
type Call = { conversationId: string; runId: string; snapshot: ToolSnapshot; sourceSequence: bigint;
  row: ToolRow | null; life: LifecycleRow; result?: ResultView; native: NativeCommand | null;
  /** A batch tool call owns several independently routed native commands. */
  natives: (NativeCommand & { index: number })[]; batch: boolean }
type History = { ansiBase64: string; completed: boolean }
const key = (...parts: unknown[]) => JSON.stringify(parts)
/** Stable identity shared by live projection and history readers. */
export function toolRowId(conversationId: string, runId: string, turnId: string, callId: string): string {
  return `tool-${createHash("sha256").update(key(conversationId, runId, turnId, callId)).digest("hex")}`
}
const nativeKey = (n: NativeCommand) => key(n.conversationId, n.terminalId, n.commandId)
const stable = (value: unknown): string => JSON.stringify(value, (_k, v: unknown) =>
  typeof v === "bigint" ? { $uint64: String(v) } : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
function reject(message: string, data: unknown[] = []): never {
  throw { source: "desktop_dispatcher", operation: "dispatch", type: "protocol_error", message, data, causes: [] } satisfies HHError
}
function identity(value: string) { if (typeof value !== "string" || !value) reject("Missing conversation or run identity") }

/** Host owns correlation, ordering, persistence delivery and display projection.
 * A library never retries or starts Session workflows. flush() is the explicit
 * Host retry point; automatically awakened lanes stay suspended after failure.
 */
export function createToolEventDispatcher(options: DispatcherOptions) {
  const parser = createToolStatusParser(options.document)
  const calls = new Map<string, Call>()
  const commands = new Map<string, History>()
  // Terminal output and completion belong to the active Session's RAM. A DB
  // append is a second, independent consumer; it must never gate live state.
  const terminalLanes = new Map<string, Promise<void>>()
  const processedTerminalCursors = new Map<string, number>()
  const terminalPending = new Map<string, { streamId: string; cursor: number; frame: TerminalFrame }[]>()
  const terminalPersistenceScheduled = new Set<string>()
  const lanes = new Map<string, Promise<void>>()
  const scheduledEvents = new Set<string>()
  const scheduledFlushes = new Map<string, Promise<void>>()
  const queues = new Map<string, { conversationId: string; runId: string; queue: ReturnType<typeof createSessionEventQueue> }>()
  const suspended = new Map<string, HHError>()
  const overflows = new Map<string, HHError>()
  const stallTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const stalled = new Set<string>()
  const failures: HHError[] = []
  const applied = new Set<string>()
  const rememberApplied = (identity: string) => {
    applied.add(identity)
    // Delivery receipts are owned by the existing bounded persistence queue.
    // Old tool snapshots/results are idempotent if replayed after this window.
    if (applied.size > 16384) {
      const oldest = applied.values().next().value
      if (oldest !== undefined) applied.delete(oldest)
    }
  }
  const pendingResults = new Map<string, { runId: string; conversationId: string; event: ObjectValue }[]>()
  const subscriptions = new Set<() => void>()
  let disposed = false
  const now = options.now ?? Date.now
  const error = (cause: unknown) => normalize_error(cause, { source: "desktop_dispatcher", operation: "dispatch" })
  const report = (cause: unknown, owner?: string) => {
    const failure = error(cause)
    failures.push(failure)
    try { options.onError?.(failure, owner) } catch (observer) { failures.push(error(observer)) }
    return failure
  }
  const persistence = (owner: string, issue: HHError | null) => {
    const pending = [...queues.values()].filter(q => q.conversationId === owner)
      .reduce((sum, q) => sum + q.queue.pending(), terminalPending.get(owner)?.length ?? 0)
    try { options.onPersistence?.(owner, pending, issue) }
    catch (cause) { report(cause, owner) }
  }
  const pendingCount = (owner: string) => [...queues.values()]
    .filter(entry => entry.conversationId === owner)
    .reduce((total, entry) => total + entry.queue.pending(), terminalPending.get(owner)?.length ?? 0)
  const stallMs = options.persistenceStallMs ?? 3000
  if (!Number.isSafeInteger(stallMs) || stallMs < 1) reject("Invalid persistence stall timeout")
  const maxPending = options.maxPendingDeliveries ?? 4096
  if (!Number.isSafeInteger(maxPending) || maxPending < 1) reject("Invalid maximum pending deliveries")
  const overflow = (owner: string, operation: "append_delivery" | "append_terminal_delta") => {
    if (overflows.has(owner)) return
    const failure: HHError = { source: "desktop_dispatcher", operation,
      type: "resource_exhausted", message: "Database backlog limit reached; later events and terminal frames cannot be persisted",
      data: [{ conversationId: owner, maxPendingDeliveries: maxPending, pending: pendingCount(owner) }], causes: [] }
    overflows.set(owner, failure)
    const timer = stallTimers.get(owner)
    if (timer) clearTimeout(timer)
    stallTimers.delete(owner)
    report(failure, owner)
    persistence(owner, failure)
  }
  const disarmStall = (owner: string) => {
    const timer = stallTimers.get(owner)
    if (timer) clearTimeout(timer)
    stallTimers.delete(owner)
  }
  const watchPending = (owner: string) => {
    if (disposed || overflows.has(owner) || pendingCount(owner) === 0 || stallTimers.has(owner) || stalled.has(owner)) return
    stallTimers.set(owner, setTimeout(() => {
      stallTimers.delete(owner)
      if (disposed || overflows.has(owner) || pendingCount(owner) === 0 || stalled.has(owner) || suspended.has(owner)) return
      stalled.add(owner)
      persistence(owner, { source: "desktop_dispatcher", operation: "append_delivery",
        type: "timeout", message: "Events are still waiting for an SQLite commit",
        data: [{ conversationId: owner, pending: pendingCount(owner), stall_ms: stallMs }], causes: [] })
    }, stallMs))
  }
  const settled = (owner: string) => {
    if (pendingCount(owner) !== 0) {
      if (!stalled.has(owner)) { disarmStall(owner); watchPending(owner) }
      return
    }
    disarmStall(owner)
    const wasStalled = stalled.delete(owner)
    if (wasStalled && !suspended.has(owner) && !overflows.has(owner)) persistence(owner, null)
  }
  const location = (owner: string): ObjectValue => {
    identity(owner)
    const value = options.locateConversation(owner)
    if (!value?.directory || !value.file) reject("Missing conversation database location", [owner])
    return value
  }
  const invoke = async (name: string, owner: string, input: ObjectValue = {}) => {
    const result = await options.database.invoke(name, { ...location(owner), ...input })
    if (!object(result) || !("error" in result)) reject("Database returned no Result envelope")
    if (result.error !== null) throw result.error
    return result.value
  }
  const publish = (call: Call, initial = false) => {
    if (!call.row) return
    const row = call.row
    // UI is an independent consumer: an observer failure never rolls back DB/ACK.
    try {
      const buffer = options.ui?.bufferFor(call.conversationId)
      if (!buffer) return
      if (initial) options.ui?.onToolReady?.(call.conversationId, structuredClone(row))
      if (buffer.snapshot().some(item => object(item) && item.id === row.id)) buffer.update(row.id, structuredClone(row))
    } catch (cause) { report(cause) }
  }
  const update = (call: Call, initial = false) => {
    if (!call.row) return
    const history = call.native ? commands.get(nativeKey(call.native)) : undefined
    const projected = parser.project(call.snapshot.name, call.snapshot.arguments, call.result,
      history ? { ansiBase64: history.ansiBase64, completed: history.completed } : undefined,
      call.snapshot.origin)
    if (call.batch) {
      const entries = (call.result?.value as { commands?: unknown[] } | undefined)?.commands
      projected.payload.streams = call.natives.map(native => {
        const stream = commands.get(nativeKey(native))
        return { terminalId: native.terminalId, commandId: native.commandId,
          index: native.index, ansiBase64: stream?.ansiBase64 ?? "", completed: stream?.completed === true }
      })
      // Update the render-only status using native completion receipts. The
      // original result is not modified and continues to own exit codes/logs.
      if (object(projected.payload.result) && Array.isArray(entries)) {
        projected.payload.result = { ...projected.payload.result, commands: entries.map((entry, index) => {
          if (!object(entry)) return entry
          const native = call.natives.find(item => item.index === index)
          const done = native && commands.get(nativeKey(native))?.completed === true
          if (!done) return entry
          const failed = entry.status === "failed" || entry.status === "killed"
            || typeof entry.exitCode === "number" && entry.exitCode !== 0
          return { ...entry, status: failed ? entry.status === "killed" ? "killed" : "failed" : "completed",
            running: false }
        }) }
      }
    }
    call.row = { ...call.row, name: projected.renderer, payload: projected.payload,
      lifecycle: { ...call.row.lifecycle, status: call.life.phase === "completed" ? "completed" : "running",
        ...(call.life.phase === "completed" ? { finishedAtMs: call.row.lifecycle.finishedAtMs ?? now() } : {}) } }
    publish(call, initial)
  }
  const bindNative = (call: Call, result: ResultView): NativeCommand | null => {
    if (call.life.kind !== "terminal_command") return null
    if (!object(result.value)) return null
    const terminalId = result.value.terminal_id ?? result.value.terminalId
    const commandId = result.value.command_id ?? result.value.commandId
    if (terminalId === undefined && commandId === undefined) return null
    if (typeof terminalId !== "string" || !terminalId.startsWith("term-") || typeof commandId !== "number" || !Number.isSafeInteger(commandId) || commandId <= 0)
      reject("Malformed native command identity")
    return { conversationId: call.conversationId, terminalId, commandId }
  }
  const bindBatchNatives = (call: Call, result: ResultView): (NativeCommand & { index: number })[] | null => {
    if ((call.snapshot.name !== "TerminalRun" && call.snapshot.name !== "TerminalWrite") || !object(result.value)
      || result.value.batch !== true) return null
    if (!Array.isArray(result.value.commands) || !result.value.commands.length)
      reject("Native terminal batch lacks commands")
    const rootTerminalId = result.value.terminalId
    const ids = new Set<string>()
    return result.value.commands.flatMap((entry: unknown, index: number) => {
      if (!object(entry)) reject("Malformed native batch command")
      const terminalId = entry.terminalId ?? entry.terminal_id ?? rootTerminalId
      const commandId = entry.commandId ?? entry.command_id
      if ((commandId === undefined || commandId === null) && entry.status === "failed") return []
      if (typeof terminalId !== "string" || !terminalId.startsWith("term-")
        || typeof commandId !== "number" || !Number.isSafeInteger(commandId) || commandId <= 0)
        reject("Malformed native batch command identity")
      const native = { conversationId: call.conversationId, terminalId, commandId, index }
      const id = nativeKey(native)
      if (ids.has(id)) reject("Duplicate native command in one batch")
      ids.add(id)
      return [native]
    })
  }
  const batchComplete = (call: Call) => call.batch && call.result !== undefined
    && call.natives.every(native => commands.get(nativeKey(native))?.completed === true)
  const finishResult = (call: Call, result: ResultView, timestamp?: number) => {
    if (call.result && stable(call.result) !== stable(result)) reject("Tool result changed after completion", [call.snapshot.callId])
    call.result = result
    const batch = bindBatchNatives(call, result)
    if (batch) {
      if (call.natives.length && stable(call.natives) !== stable(batch)) reject("Terminal batch changed native identities")
      call.natives = batch; call.batch = true
      if (batchComplete(call)) call.life = { ...call.life, phase: "completed" }
      if (call.row && call.life.phase === "completed" && timestamp !== undefined)
        call.row.lifecycle.finishedAtMs ??= Math.max(call.row.lifecycle.startedAtMs, timestamp)
      update(call)
      return
    }
    const n = bindNative(call, result)
    if (n) {
      if (call.native && nativeKey(call.native) !== nativeKey(n)) reject("Tool result changed native identity")
      call.native = n
      if (commands.get(nativeKey(n))?.completed) call.life = stepLifecycle(call.life, { kind: "delivered", native: n })
    }
    if (call.life.kind === "terminal_command" && !n && !result.success) {
      call.life = stepLifecycle(call.life, { kind: "creation_failed", conversationId: call.conversationId,
        turnId: call.snapshot.turnId, callId: call.snapshot.callId })
    } else {
      if (call.life.kind === "terminal_command" && !n) reject("Successful terminal result has no native command")
      call.life = stepLifecycle(call.life, { kind: "result", conversationId: call.conversationId,
        turnId: call.snapshot.turnId, callId: call.snapshot.callId, native: n })
    }
    if (call.row && call.life.phase === "completed" && timestamp !== undefined)
      call.row.lifecycle.finishedAtMs ??= Math.max(call.row.lifecycle.startedAtMs, timestamp)
    update(call)
  }
  const matchingCall = (owner: string, runId: string, event: ObjectValue, result: ToolResult) => {
    const sequence = BigInt(uint64(event.sequence))
    // Result events currently omit turn_id. Ordered native sequence establishes
    // the causal snapshot, even when the same call ID is reused in another turn.
    const candidates = [...calls.values()].filter(c => c.conversationId === owner && c.runId === runId
      && c.snapshot.callId === result.callId && c.sourceSequence <= sequence
      && (result.turnId === undefined || result.turnId === c.snapshot.turnId))
    candidates.sort((a, b) => a.sourceSequence < b.sourceSequence ? 1 : -1)
    return candidates[0]
  }
  const applySession = (owner: string, runId: string, event: ObjectValue, restored = false) => {
    const parsed = parser.parse(event)
    if (!parsed) return
    if (parsed.kind === "result") {
      const call = matchingCall(owner, runId, event, parsed)
      if (call) {
        if (parsed.origin && call.snapshot.origin
          && stable(parsed.origin) !== stable(call.snapshot.origin))
          reject("MCP result origin changed after tool snapshot", [parsed.callId])
        if (parsed.origin && !call.snapshot.origin) call.snapshot.origin = parsed.origin
        finishResult(call, parsed.result, Number(uint64(event.timestamp_ms)))
      }
      else {
        const id = key(owner, runId, parsed.callId), list = pendingResults.get(id) ?? []
        list.push({ conversationId: owner, runId, event }); pendingResults.set(id, list)
      }
      return
    }
    const id = key(owner, runId, parsed.turnId, parsed.callId)
    const existing = calls.get(id)
    if (existing) {
      if (existing.snapshot.name !== parsed.name || existing.snapshot.toolIndex !== parsed.toolIndex
        || stable(existing.snapshot.arguments) !== stable(parsed.arguments)) reject("Ready tool call changed")
      return
    }
    const projected = parser.hasTool(parsed.name, parsed.origin)
      ? parser.project(parsed.name, parsed.arguments, undefined, undefined, parsed.origin) : null
    const call: Call = { conversationId: owner, runId, snapshot: parsed, sourceSequence: BigInt(uint64(event.sequence)),
      result: undefined, native: null, natives: [], batch: false,
      life: { conversationId: owner, turnId: parsed.turnId, callId: parsed.callId, kind: projected?.lifecycle ?? "ordinary",
        phase: "running", native: null, delivered: [] },
      row: projected ? { type: "tool", id: toolRowId(owner, runId, parsed.turnId, parsed.callId), name: projected.renderer,
        callId: parsed.callId, payload: projected.payload, lifecycle: { status: "running", startedAtMs: Number(uint64(event.timestamp_ms)) } } : null }
    calls.set(id, call)
    update(call, !restored)
    const pendingKey = key(owner, runId, parsed.callId), pending = pendingResults.get(pendingKey) ?? []
    pendingResults.delete(pendingKey)
    for (const item of pending) applySession(owner, runId, item.event, restored)
  }
  const runLane = (owner: string, work: () => Promise<void>): Promise<void> => {
    const next = (lanes.get(owner) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (disposed) reject("Dispatcher is disposed")
      try { await work() } catch (cause) {
        // Stop the failing writer, not the live Session/render projection.
        const failure = error(cause)
        if (!suspended.has(owner)) report(cause, owner)
        suspended.set(owner, failure)
        persistence(owner, failure)
        throw failure
      }
    })
    lanes.set(owner, next)
    // A failed explicit flush still rejects to its caller. The detached lane
    // reference must not become an unhandled rejection during shutdown.
    void next.catch(() => {})
    return next
  }
  const processQueue = async (owner: string, runId: string, queue: ReturnType<typeof createSessionEventQueue>) => {
    for (;;) {
      // Decode at most 64 queued events per iteration; ACK remains per committed event.
      const batch = queue.readBatch(64)
      if (!batch.events.length) return
      for (const [index, raw] of batch.events.entries()) {
        if (!object(raw)) reject("Session buffer contains a non-object event")
        const rawReferences = Array.isArray(raw.references) ? raw.references : []
        const event = { ...raw, references: [...rawReferences.filter(r => !object(r) || r.type !== "desktop_run_id"), { type: "desktop_run_id", value: runId }] }
        const commandId = raw.command_id ?? (object(raw.data) ? raw.data.command_id : undefined)
        const delivery = key(runId, raw.kind, uint64(raw.sequence), raw.source, raw.type,
          commandId === undefined || commandId === null ? null : uint64(commandId))
        await invoke("append_delivery", owner, { delivery_id: createHash("sha256").update(delivery).digest("hex"), event,
          ...(options.protocolRegistryPath ? { protocol_registry_path: options.protocolRegistryPath } : {}) })
        queue.ack(batch.after + index + 1)
        settled(owner)
      }
    }
  }
  const queueWake = (owner: string) => {
    if (disposed || options.autoDispatch === false || suspended.has(owner) || scheduledEvents.has(owner)) return
    scheduledEvents.add(owner)
    void runLane(owner, async () => {
      for (const entry of queues.values()) if (entry.conversationId === owner)
        await processQueue(owner, entry.runId, entry.queue)
    }).catch(() => {}).finally(() => {
      scheduledEvents.delete(owner)
      if (!disposed && !suspended.has(owner) && pendingCount(owner)) {
        if ([...queues.values()].some(entry => entry.conversationId === owner && entry.queue.pending())) queueWake(owner)
        else persistInBackground(owner)
      }
    })
  }
  const flush = (owner: string): Promise<void> => {
    identity(owner)
    const existing = scheduledFlushes.get(owner)
    if (existing) return existing
    const running = runLane(owner, async () => {
      const recovering = suspended.has(owner)
      suspended.delete(owner)
      for (const entry of queues.values()) if (entry.conversationId === owner) await processQueue(owner, entry.runId, entry.queue)
      await persistTerminal(owner)
      if (recovering) {
        stalled.delete(owner)
        if (!overflows.has(owner)) persistence(owner, null)
      }
    })
    const result = running.then(() => {
      if (overflows.has(owner)) throw overflows.get(owner)!
    }).finally(() => { scheduledFlushes.delete(owner) })
    scheduledFlushes.set(owner, result)
    void result.catch(() => {})
    return result
  }
  const completeCommand = (native: NativeCommand) => {
    const id = nativeKey(native), history = commands.get(id)
    if (!history) reject("Completion has no processed command history")
    commands.set(id, { ansiBase64: history.ansiBase64, completed: true })
    for (const call of calls.values()) {
      if (call.native && nativeKey(call.native) === id) {
        call.life = stepLifecycle(call.life, { kind: "delivered", native }); update(call)
      } else if (call.natives.some(item => nativeKey(item) === id)) {
        if (batchComplete(call)) call.life = { ...call.life, phase: "completed" }
        update(call)
      }
    }
  }
  const persistTerminal = async (owner: string) => {
    const pending = terminalPending.get(owner)
    while (pending?.length) {
      const { streamId, cursor, frame } = pending[0]!
      await invoke("append_terminal_delta", owner, {
        stream_id: streamId, cursor, terminal_id: frame.terminalId,
        command_id: frame.commandId, bytes_base64: frame.bytesBase64,
        completed: frame.kind === "completed",
      })
      pending.shift()
    }
    if (pending?.length === 0) terminalPending.delete(owner)
    settled(owner)
  }
  const persistInBackground = (owner: string) => {
    if (disposed || suspended.has(owner) || terminalPersistenceScheduled.has(owner)
      || !terminalPending.get(owner)?.length) return
    // The DB lane may be stuck on an earlier Session event. Neither that nor
    // a DB failure is allowed to prevent receiving further terminal frames.
    terminalPersistenceScheduled.add(owner)
    void runLane(owner, () => persistTerminal(owner)).catch(() => {}).finally(() => {
      terminalPersistenceScheduled.delete(owner)
      if (terminalPending.get(owner)?.length && !suspended.has(owner)) persistInBackground(owner)
    })
  }
  const terminalLane = (owner: string, work: () => Promise<void>) => {
    const current = (terminalLanes.get(owner) ?? Promise.resolve()).catch(() => {})
      .then(work)
    terminalLanes.set(owner, current)
    return current
  }
  const dispatchTerminal = async (conversationId: string, inbox: TerminalInbox): Promise<void> => {
      identity(conversationId)
      return terminalLane(conversationId, async () => {
        try {
          const batch = await inbox.readBatch(conversationId)
          if (!Number.isSafeInteger(batch.after) || batch.after < 0 || batch.through !== batch.after + batch.frames.length)
            reject("Invalid terminal batch cursor")
          const streamKey = key(conversationId, batch.streamId)
          for (const [index, frame] of batch.frames.entries()) {
            if (frame.conversationId !== conversationId) reject("PTY frame belongs to another conversation")
            const cursor = batch.after + index + 1
            if (cursor > (processedTerminalCursors.get(streamKey) ?? 0)) {
              const id = nativeKey(frame), history = commands.get(id)
              // Re-encode decoded bytes: concatenating Base64 fragments would
              // corrupt split UTF-8/three-byte boundaries.
              const data = frame.bytesBase64 ? Buffer.from(frame.bytesBase64, "base64") : Buffer.alloc(0)
              const previous = history?.ansiBase64 ? Buffer.from(history.ansiBase64, "base64") : Buffer.alloc(0)
              const combined = data.length ? Buffer.concat([previous, data]).toString("base64")
                : history?.ansiBase64 ?? ""
              commands.set(id, { ansiBase64: combined,
                completed: history?.completed === true || frame.kind === "completed" })
              const native: NativeCommand = { conversationId, terminalId: frame.terminalId, commandId: frame.commandId }
              if (frame.kind === "completed") completeCommand(native)
              else for (const call of calls.values())
                if (call.native && nativeKey(call.native) === id
                  || call.natives.some(item => nativeKey(item) === id)) update(call)
              if (!overflows.has(conversationId)) {
                if (pendingCount(conversationId) >= maxPending) overflow(conversationId, "append_terminal_delta")
                else {
                  const pending = terminalPending.get(conversationId) ?? []
                  pending.push({ streamId: batch.streamId, cursor, frame })
                  terminalPending.set(conversationId, pending)
                }
              }
              processedTerminalCursors.set(streamKey, cursor)
              watchPending(conversationId)
            }
            // ACK is worker-buffer ownership only. The output and finish have
            // already reached RAM/UI and their separate persistence queue.
            await inbox.ack(conversationId, cursor)
          }
        } finally {
          // Even a lost ACK reply must not lose the already-processed bytes.
          persistInBackground(conversationId)
        }
      })
    }
  return {
    sessionBuffer(conversationId: string, runId: string) {
      identity(conversationId); identity(runId)
      const id = key(conversationId, runId)
      let entry = queues.get(id)
      if (!entry) { entry = { conversationId, runId, queue: createSessionEventQueue() }; queues.set(id, entry) }
      const queue = entry.queue
      return { push(...events: unknown[]) {
        if (disposed) reject("Dispatcher is disposed")
        // The Session's RAM/projection advances before any asynchronous DB
        // operation. SQLite can fail or never answer after native completion.
        for (const raw of events) {
          if (!object(raw)) continue
          try {
            const commandId = raw.command_id ?? (object(raw.data) ? raw.data.command_id : undefined)
            const delivery = key(runId, raw.kind, uint64(raw.sequence), raw.source, raw.type,
              commandId === undefined || commandId === null ? null : uint64(commandId))
            const identity = key(conversationId, delivery)
            if (!applied.has(identity)) {
              applySession(conversationId, runId, raw)
              rememberApplied(identity)
            }
          } catch (cause) {
            // The original raw event remains in the persistence queue even if
            // this presentation projection fails.
            report(cause, conversationId)
          }
        }
        const available = overflows.has(conversationId) ? 0 : Math.max(0, maxPending - pendingCount(conversationId))
        const cursor = available > 0 ? queue.push(...events.slice(0, available)) : queue.push()
        if (events.length > available) overflow(conversationId, "append_delivery")
        watchPending(conversationId)
        if (queue.pending()) queueWake(conversationId)
        return cursor
      }, readBatch: queue.readBatch, ack: queue.ack, pending: queue.pending }
    },
    flush,
    dispatchTerminal: (owner: string, inbox: TerminalInbox) => dispatchTerminal(owner, inbox),
    /** Caller owns connection lifetime; no implicit reconnect or retry. */
    connectTerminal(inbox: TerminalInbox) {
      if (!inbox.subscribe) reject("Inbox has no availability subscription")
      const stop = inbox.subscribe(owner => {
        void dispatchTerminal(owner, inbox).catch(cause => { report(cause, owner) })
      })
      subscriptions.add(stop)
      return () => { stop(); subscriptions.delete(stop) }
    },
    rows(conversationId: string): ToolRow[] {
      return [...calls.values()].flatMap(c => c.conversationId === conversationId && c.row ? [structuredClone(c.row)] : [])
    },
    /** Native resources created by this run, independent of loaded UI/history. */
    nativeCommands(conversationId: string, runId: string): NativeCommand[] {
      return [...calls.values()].flatMap(c => c.conversationId === conversationId && c.runId === runId
        ? [...(c.native ? [structuredClone(c.native)] : []), ...c.natives.map(({ index: _unused, ...native }) => structuredClone(native))] : [])
    },
    refresh(conversationId: string) { for (const call of calls.values()) if (call.conversationId === conversationId) publish(call) },
    async restore(conversationId: string): Promise<ToolRow[]> {
      await runLane(conversationId, async () => {
        const events = await invoke("read_all", conversationId)
        if (!Array.isArray(events)) reject("Invalid event history")
        for (const event of events) {
          if (!object(event)) reject("Invalid historical event")
          const ref = Array.isArray(event.references) ? event.references.find(r => object(r) && r.type === "desktop_run_id") : undefined
          const runId = object(ref) && typeof ref.value === "string" ? ref.value : "legacy-history"
          applySession(conversationId, runId, event, true)
        }
        for (const call of calls.values()) if (call.conversationId === conversationId
          && (call.native || call.natives.length)) {
          for (const n of [...(call.native ? [call.native] : []), ...call.natives]) {
            const history = await invoke("read_terminal_stream", conversationId, { terminal_id: n.terminalId, command_id: n.commandId })
            if (!object(history) || typeof history.ansiBase64 !== "string" || typeof history.completed !== "boolean") reject("Invalid historical terminal stream")
            commands.set(nativeKey(n), { ansiBase64: history.ansiBase64, completed: history.completed })
            if (history.completed && call.native) call.life = stepLifecycle(call.life, { kind: "delivered", native: n })
          }
          if (batchComplete(call)) call.life = { ...call.life, phase: "completed" }
          update(call)
        }
      })
      return [...calls.values()].flatMap(c => c.conversationId === conversationId && c.row ? [structuredClone(c.row)] : [])
    },
    errors: () => failures.slice(),
    async dispose() {
      for (const stop of subscriptions) stop()
      subscriptions.clear()
      disposed = true
      for (const owner of stallTimers.keys()) disarmStall(owner)
      // DB and inbox owners may have unresolved Promises. Disconnecting this
      // dispatcher never waits for external services to settle.
    },
  }
}
