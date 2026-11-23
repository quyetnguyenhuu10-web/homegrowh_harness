import { createHash } from "node:crypto"
import { normalize_error, type HHError } from "@hh/error-contract"
import { createToolStatusParser, object, stepLifecycle, uint64 } from "@hh/tool-status"
import type { LifecycleRow, NativeCommand, ObjectValue, ResultView, ToolSnapshot, ToolResult } from "@hh/tool-status"
import { createSessionEventQueue as createEventQueue } from "./event_buffer.shared_leaf.js"
/** Public composition retains the zero-argument queue API and a single
 * canonical error conversion; independent queue state has no runtime
 * dependency on the process's error adapter. */
export function createSessionEventQueue() {
  return createEventQueue(normalize_error)
}

export type ToolRow = { type: "tool"; id: string; name: string; callId: string; sendId?: string; payload: ObjectValue;
  lifecycle: { status: "running" | "completed"; startedAtMs: number; finishedAtMs?: number } }
export type DatabaseHandle = { invoke(name: string, input: ObjectValue): Promise<{ value: unknown; error: unknown }> }
export type TerminalFrame = NativeCommand & { kind: "output" | "completed"; bytesBase64: string }
export type TerminalInbox = {
  readBatch(conversationId: string): Promise<{ streamId: string; after: number; through: number; frames: TerminalFrame[] }>
  ack(conversationId: string, cursor: number): Promise<void>
  subscribe?(listener: (conversationId: string) => void): () => void
}
/** Structural receipt contract for a database-owner supplied persistence port.
 * The Chat package contains no Journal writer/reader or on-disk codec. */
type SessionCommitJournal = {
  version: 1
  owner: string
  runId: string
  createdAtMs: number
  events: unknown[]
  terminalFrames: { streamId: string; cursor: number; frame: {
    conversationId: string; terminalId: string; bytesBase64: string; kind: "output" | "completed"
  } }[]
}
/** Persistence is owned by the Host that owns the conversation SQLite DB.
 * In the split Root/Chat architecture only Root provides this port; Chat's
 * projection-only dispatcher must never create, replay, or delete receipts. */
export type SessionJournalPort = {
  write(directory: string, record: SessionCommitJournal,
    normalizeError: (cause: unknown, context: { source: string; operation: string; data: unknown[] }) => HHError): Promise<void>
  read(directory: string, owner: string,
    onInvalid?: (error: unknown, filename: string) => void): Promise<SessionCommitJournal[]>
  remove(directory: string, runId: string): Promise<void>
}
export type DispatcherOptions = {
  document: unknown
  database: DatabaseHandle
  /** Trusted Host metadata lookup, always called with the event's owner. */
  locateConversation(conversationId: string): { directory: string; file: string }
  /** Root/DB Host's durable filesystem receipt implementation. */
  journal?: SessionJournalPort
  /** Root-controlled filesystem location, co-located with the database by default. */
  journalDirectory?(conversationId: string): string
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
  /** Legacy compatibility option; live proven prefixes use bounded DB writes. */
  persistenceStallMs?: number
  /** Legacy compatibility option; native RAM is not capped by the DB backlog. */
  maxPendingDeliveries?: number
  now?(): number
  /** Disable wake-driven processing when a caller explicitly owns the pump. */
  autoDispatch?: boolean
  /** A projection consumer of a Root-managed stream leaves durable writes to Root. */
  projectionOnly?: boolean
}
type Call = { conversationId: string; runId: string; snapshot: ToolSnapshot; sourceSequence: bigint;
  snapshotAtMs: number;
  row: ToolRow | null; life: LifecycleRow; result?: ResultView; native: NativeCommand | null;
  /** The native Session, not the model arguments or a result snapshot, proves
   * which processes started in PTY=false mode before tool_result exists. */
  earlyPipeTerminals: Set<string>;
  /** Approximate live start from the trusted native terminal_started event;
   * the final tool result replaces it with the native process timestamp. */
  earlyPipeStartedAtMs: Map<string, number>;
  /** A batch tool call owns several independently routed native commands. */
  natives: (NativeCommand & { index: number })[]; batch: boolean }
type History = { ansiBase64: string; completed: boolean }
const key = (...parts: unknown[]) => JSON.stringify(parts)
/** Keep only canonical output and diagnostics. Provider SSE deltas are already
 * handled by the live transcript and cannot become a second model history.
 */
export function durableSessionEvent(event: unknown): boolean {
  // Provider binary payload was already saved by the generated-image asset
  // owner. Only the resulting asset metadata event belongs in the DB.
  if (object(event) && event.source === "provider" && event.type === "output_images") return false
  if (!object(event) || event.source !== "provider" || event.type !== "data"
    || !object(event.data) || typeof event.data.raw !== "string"
    || event.data.raw === "[DONE]") return true
  try {
    const packet: unknown = JSON.parse(event.data.raw)
    if (!object(packet)) return true
    if (packet.type === "response.completed") return true
    if (Array.isArray(packet.choices) && packet.choices.length > 0
      && packet.choices.every(choice => object(choice) && object(choice.delta))) return false
    if (typeof packet.type === "string"
      && (packet.type.startsWith("response.output_") || packet.type.startsWith("response.content_part.")
        || packet.type === "response.reasoning_summary_text.delta"
        || packet.type === "response.reasoning_text.delta")) return false
    return true
  } catch { return true }
}
/** Stable identity shared by live projection and history readers. */
export function toolRowId(conversationId: string, runId: string, turnId: string, callId: string): string {
  return `tool-${createHash("sha256").update(key(conversationId, runId, turnId, callId)).digest("hex")}`
}
const nativeKey = (n: NativeCommand) => key(n.conversationId, n.terminalId)
const stable = (value: unknown): string => JSON.stringify(value, (_k, v: unknown) =>
  typeof v === "bigint" ? { $uint64: String(v) } : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
function reject(message: string, data: unknown[] = []): never {
  throw { source: "desktop_dispatcher", operation: "dispatch", type: "protocol_error", message, data, causes: [] } satisfies HHError
}
function identity(value: string) { if (typeof value !== "string" || !value) reject("Missing conversation or run identity") }

/** Host owns correlation, ordering, persistence delivery and display projection.
 * Live projections never wait for SQLite. Proven immutable prefixes may be
 * committed in bounded batches; the unfinished suffix is sealed after EOF.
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
  const lanes = new Map<string, Promise<void>>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const retryAttempts = new Map<string, number>()
  type SessionQueue = { conversationId: string; runId: string; queue: ReturnType<typeof createSessionEventQueue>;
    sealed: boolean; terminalFrames: { streamId: string; cursor: number; frame: TerminalFrame }[];
    journal?: SessionCommitJournal; journaling?: Promise<SessionCommitJournal | null>;
    committed?: boolean; flushHeld?: boolean;
    /** Prefix bounds are queue-relative. No unproven user input crosses them. */
    provenThrough: number; persistedThrough: number; needsModelProof: boolean }
  const queues = new Map<string, SessionQueue>()
  const activeFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const lastJournalTime = new Map<string, number>()
  const reportedUnreadable = new Set<string>()
  const failures: HHError[] = []
  const applied = new Set<string>()
  const rememberApplied = (appliedIdentity: string) => {
    applied.add(appliedIdentity)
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
      .reduce((sum, q) => sum + (q.journal ? q.journal.events.length + q.journal.terminalFrames.length
        : q.queue.pending() + q.terminalFrames.length), terminalPending.get(owner)?.length ?? 0)
    try { options.onPersistence?.(owner, pending, issue) }
    catch (cause) { report(cause, owner) }
  }
  const pendingCount = (owner: string) => [...queues.values()]
    .filter(entry => entry.conversationId === owner)
    .reduce((total, entry) => total + (entry.journal
      ? entry.journal.events.length + entry.journal.terminalFrames.length
      : entry.queue.pending() + entry.terminalFrames.length),
      terminalPending.get(owner)?.length ?? 0)
  const settled = (owner: string) => { if (!pendingCount(owner)) persistence(owner, null) }
  const location = (owner: string): ObjectValue => {
    identity(owner)
    const value = options.locateConversation(owner)
    if (!value?.directory || !value.file) reject("Missing conversation database location", [owner])
    return value
  }
  const journalDirectory = (owner: string): string => {
    const directory = options.journalDirectory?.(owner) ?? location(owner).directory
    if (typeof directory !== "string" || !directory)
      reject("Missing local Session journal directory")
    return directory
  }
  const journalStore = (): SessionJournalPort => {
    if (!options.journal) reject("Session Journal requires an explicit database-owner port")
    return options.journal
  }
  const invoke = async (name: string, owner: string, input: ObjectValue = {}) => {
    const result = await options.database.invoke(name, { ...location(owner), ...input })
    if (!object(result) || !("error" in result)) reject("Database returned no Result envelope")
    if (result.error !== null) throw result.error
    return result.value
  }
  /** Stable native identity is identical in active and final deliveries.
   * Final EOF replay can therefore deduplicate an already committed prefix. */
  const deliveryFor = (runId: string, raw: unknown) => {
    if (!object(raw)) reject("Session buffer contains a non-object event")
    const rawReferences = Array.isArray(raw.references) ? raw.references : []
    const event = { ...raw, references: [...rawReferences.filter(r => !object(r) || r.type !== "desktop_run_id"),
      { type: "desktop_run_id", value: runId }] }
    const commandId = raw.command_id ?? (object(raw.data) ? raw.data.command_id : undefined)
    const delivery = key(runId, raw.kind, uint64(raw.sequence), raw.source, raw.type,
      commandId === undefined || commandId === null ? null : uint64(commandId))
    return { delivery_id: createHash("sha256").update(delivery).digest("hex"), event }
  }
  /** DB writes run behind each owner's existing serialization lane, never
   * from the native callback. An unproven user message freezes the prefix
   * until native model_response_started; a 401 cannot persist that user as an
   * accepted turn. SQLite errors retain the original queue for EOF retry. */
  const persistActivePrefix = async (owner: string, entry: SessionQueue): Promise<void> => {
    while (!entry.sealed && entry.persistedThrough < entry.provenThrough) {
      const count = Math.min(128, entry.provenThrough - entry.persistedThrough)
      const events = entry.queue.stageLiveChunk(entry.persistedThrough, count).events
      await invoke("append_session_delivery_prefix", owner, {
        deliveries: events.map(raw => deliveryFor(entry.runId, raw)),
        ...(options.protocolRegistryPath ? { protocol_registry_path: options.protocolRegistryPath } : {}),
      })
      entry.persistedThrough += count
    }
  }
  const flushActive = (owner: string, runId: string): Promise<void> => {
    const entry = queues.get(key(owner, runId))
    if (!entry || entry.sealed || entry.provenThrough <= entry.persistedThrough)
      return Promise.resolve()
    const task = runLane(owner, () => persistActivePrefix(owner, entry))
    void task.catch(() => {
      // A DB error must never stop or hold the native Session. The same
      // stable prefix retries on the existing owner lane; no second queue.
      if (disposed || options.autoDispatch === false || retryTimers.has(owner)) return
      const attempt = (retryAttempts.get(owner) ?? 0) + 1
      retryAttempts.set(owner, attempt)
      const delay = Math.min(60000, 2000 * 2 ** Math.min(attempt - 1, 5))
      const timer = setTimeout(() => {
        retryTimers.delete(owner)
        if (!disposed) void flush(owner).catch(() => {})
      }, delay)
      timer.unref?.()
      retryTimers.set(owner, timer)
    })
    return task
  }
  const scheduleActiveFlush = (entry: SessionQueue) => {
    if (disposed || entry.sealed || options.autoDispatch === false
      || entry.provenThrough <= entry.persistedThrough) return
    const id = key(entry.conversationId, entry.runId)
    if (activeFlushTimers.has(id)) return
    // Large bursts are shipped immediately; sparse SSE snapshots are shipped
    // on a short schedule without creating a second transcript buffer.
    const delay = entry.provenThrough - entry.persistedThrough >= 128 ? 0 : 1500
    const timer = setTimeout(() => {
      activeFlushTimers.delete(id)
      if (!disposed && !entry.sealed)
        void flushActive(entry.conversationId, entry.runId).catch(() => {})
    }, delay)
    timer.unref?.()
    activeFlushTimers.set(id, timer)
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
    if (call.snapshot.name === "TerminalRun" && !call.result && (call.native || call.natives.length)) {
      // Native allocation precedes tool_result for blocking PTY=false commands.
      // Preserve command indices even if command 0 failed before allocation:
      // the UI must never let an adjacent command inherit its terminal ID.
      // This is a display preview only; the original result remains untouched.
      const previewNative = (native: NativeCommand & { index?: number }) => ({
        ...native, ...(call.earlyPipeStartedAtMs.has(native.terminalId)
          ? { startedAtMs: call.earlyPipeStartedAtMs.get(native.terminalId) } : {}),
      })
      projected.payload.nativeCommands = call.batch && Array.isArray(call.snapshot.arguments.commands)
        ? Array.from({ length: call.snapshot.arguments.commands.length }, (_value, index) => {
          const native = call.natives.find(native => native.index === index)
          return native ? previewNative(native) : null
        })
        : [call.native ? previewNative(call.native) : null]
      // This result-shaped object only enables the in-flight terminal preview.
      // It is NOT the original model-visible tool result. Tell the SDK that
      // the real result remains pending so the finish action is still offered.
      projected.payload.earlyFinishPendingResult = true
      projected.payload.result = {
        ...(call.native ? { terminalId: call.native.terminalId } : { batch: true }),
        pty: false, status: "running",
      }
    }
    if (call.batch) {
      const entries = (call.result?.value as { commands?: unknown[] } | undefined)?.commands
      projected.payload.streams = call.natives.map(native => {
        const stream = commands.get(nativeKey(native))
        return { terminalId: native.terminalId,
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
          return { ...entry, status: entry.status === "stopped_by_user" ? "stopped_by_user"
            : failed ? entry.status === "killed" ? "killed" : "failed" : "completed",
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
    if (call.life.kind !== "terminal_command" || !object(result.value)) return null
    const terminalId = result.value.terminal_id ?? result.value.terminalId
    if (terminalId === undefined) return null
    if (typeof terminalId !== "string" || !terminalId.startsWith("term-"))
      reject("Malformed native terminal identity")
    return { conversationId: call.conversationId, terminalId }
  }
  const bindBatchNatives = (call: Call, result: ResultView): (NativeCommand & { index: number })[] | null => {
    if ((call.snapshot.name !== "TerminalRun" && call.snapshot.name !== "TerminalWrite") || !object(result.value)
      || result.value.batch !== true) return null
    if (!Array.isArray(result.value.commands) || !result.value.commands.length)
      reject("Native terminal batch lacks commands")
    const rootTerminalId = result.value.terminalId
    const ids = new Set<string>()
    return result.value.commands.flatMap((entry: unknown, index: number) => {
      if (!object(entry)) reject("Malformed native batch terminal")
      const terminalId = entry.terminalId ?? entry.terminal_id ?? rootTerminalId
      if (entry.status === "failed") return []
      if (typeof terminalId !== "string" || !terminalId.startsWith("term-"))
        reject("Malformed native batch terminal identity")
      const native = { conversationId: call.conversationId, terminalId, index }
      const id = nativeKey(native)
      if (ids.has(id)) reject("Duplicate native terminal in one batch")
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
    if (event.source === "sessions_v2" && event.type === "terminal_started") {
      const data = event.data
      if (!object(data) || typeof data.tool_call_id !== "string" || !data.tool_call_id
        || typeof data.terminal_id !== "string" || !data.terminal_id.startsWith("term-")
        || data.pty !== false || data.command_index !== undefined
          && (!Number.isSafeInteger(data.command_index) || (data.command_index as number) < 0))
        reject("Malformed native terminal start identity")
      const candidates = [...calls.values()].filter(call => call.conversationId === owner && call.runId === runId
        && call.snapshot.callId === data.tool_call_id && call.snapshot.name === "TerminalRun"
        && !call.result && call.life.phase === "running"
        && call.sourceSequence < BigInt(uint64(event.sequence)))
      candidates.sort((a, b) => a.sourceSequence < b.sourceSequence ? 1 : -1)
      const call = candidates[0]
      if (!call) reject("Terminal start has no active TerminalRun snapshot", [data.tool_call_id])
      const native = { conversationId: owner, terminalId: data.terminal_id }
      if (Array.isArray(call.snapshot.arguments.commands)) {
        const index = data.command_index
        if (typeof index !== "number" || index >= call.snapshot.arguments.commands.length)
          reject("Terminal batch start has no command index")
        const previous = call.natives.find(item => item.index === index)
        if (previous && nativeKey(previous) !== nativeKey(native))
          reject("Terminal command index changed identity")
        if (!previous) {
          if (call.natives.some(item => nativeKey(item) === nativeKey(native)))
            reject("Duplicate native terminal in one batch")
          call.natives.push({ ...native, index }); call.batch = true
        }
      } else {
        if (call.native && nativeKey(call.native) !== nativeKey(native))
          reject("Terminal command changed identity before result")
        call.native = native
      }
      call.earlyPipeTerminals.add(native.terminalId)
      // A command is now definitely allocated. Show a live, approximate
      // per-command clock without borrowing the enclosing tool-call start.
      // Native startedAtMs in the final result supersedes this timestamp.
      call.earlyPipeStartedAtMs.set(native.terminalId, Number(uint64(event.timestamp_ms)))
      update(call)
      return
    }
    const parsed = parser.parse(event)
    if (!parsed) return
    if (parsed.kind === "result") {
      const call = matchingCall(owner, runId, event, parsed)
      if (call) {
        if (parsed.origin && call.snapshot.origin
          && stable(parsed.origin) !== stable(call.snapshot.origin))
          reject("MCP result origin changed after tool snapshot", [parsed.callId])
        if (parsed.origin && !call.snapshot.origin) call.snapshot.origin = parsed.origin
        // The native provider snapshot cannot know Workspace's MCP route.
        // When the ORIGINAL result includes its existing origin field, create
        // the same renderer row as a snapshot with origin would have created.
        // Do not invent a new event type, payload or independent UI preview.
        if (!call.row && call.snapshot.origin
          && parser.hasTool(call.snapshot.name, call.snapshot.origin)) {
          const projection = parser.project(call.snapshot.name,
            call.snapshot.arguments, undefined, undefined, call.snapshot.origin)
          call.life = { ...call.life, kind: projection.lifecycle }
          call.row = { type: "tool",
            id: toolRowId(owner, runId, call.snapshot.turnId, call.snapshot.callId),
            name: projection.renderer, callId: call.snapshot.callId, sendId: runId,
            payload: projection.payload,
            lifecycle: { status: "running", startedAtMs: call.snapshotAtMs } }
          update(call, !restored)
        }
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
      snapshotAtMs: Number(uint64(event.timestamp_ms)),
      result: undefined, native: null, natives: [], batch: false,
      earlyPipeTerminals: new Set(), earlyPipeStartedAtMs: new Map(),
      life: { conversationId: owner, turnId: parsed.turnId, callId: parsed.callId, kind: projected?.lifecycle ?? "ordinary",
        phase: "running", native: null, delivered: [] },
      row: projected ? { type: "tool", id: toolRowId(owner, runId, parsed.turnId, parsed.callId), name: projected.renderer,
        callId: parsed.callId, sendId: runId, payload: projected.payload,
        lifecycle: { status: "running", startedAtMs: Number(uint64(event.timestamp_ms)) } } : null }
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
        report(cause, owner)
        persistence(owner, failure)
        throw failure
      }
      return undefined
    })
    lanes.set(owner, next)
    // A failed explicit flush still rejects to its caller. The detached lane
    // reference must not become an unhandled rejection during shutdown.
    void next.catch(() => {})
    return next
  }
  const checkpointJournal = (owner: string, entry: SessionQueue): Promise<SessionCommitJournal | null> => {
    if (entry.journal) return Promise.resolve(entry.journal)
    if (entry.journaling) return entry.journaling
    if (!entry.sealed) return Promise.reject(Error("Cannot checkpoint an active Session"))
    const count = entry.queue.pending()
    if (!count && !entry.terminalFrames.length) return Promise.resolve(null)
    const events: unknown[] = []
    for (let offset = 0; offset < count; offset += 128)
      events.push(...entry.queue.stageChunk(offset, 128).events)
    const createdAtMs = Math.max(Date.now(), (lastJournalTime.get(owner) ?? 0) + 1)
    lastJournalTime.set(owner, createdAtMs)
    const snapshot: SessionCommitJournal = { version: 1, owner, runId: entry.runId, createdAtMs,
      events, terminalFrames: structuredClone(entry.terminalFrames) }
    const directory = journalDirectory(owner)
    if (typeof directory !== "string") return Promise.reject(Error("Missing Session journal directory"))
    const pending = journalStore().write(directory, snapshot, normalize_error).then(() => {
      entry.journal = snapshot
      return snapshot
    }).finally(() => { if (entry.journaling === pending) entry.journaling = undefined })
    entry.journaling = pending
    return pending
  }
  const processQueue = async (owner: string, entry: SessionQueue) => {
    // Even if the DB worker hangs or crashes, the Session batch must already
    // exist on disk before SQLite staging begins or RAM is released.
    const journal = await checkpointJournal(owner, entry)
    if (!journal) return
    const { runId, queue } = entry
    if (!entry.committed) {
      const count = journal.events.length, terminals = journal.terminalFrames
      const chunks = Math.max(Math.ceil(count / 128), Math.ceil(terminals.length / 64))
      for (let index = 0; index < chunks; index++) {
        const deliveries = journal.events.slice(index * 128, index * 128 + 128).map(raw => {
          return deliveryFor(runId, raw)
        })
        await invoke("stage_session_delivery_chunk", owner, { session_id: runId, chunk_index: index,
          deliveries, terminals: terminals.slice(index * 64, index * 64 + 64).map(({ streamId, cursor, frame }) => ({
            stream_id: streamId, cursor, terminal_id: frame.terminalId,
            command_id: 1, bytes_base64: frame.bytesBase64, completed: frame.kind === "completed",
          })),
          ...(options.protocolRegistryPath ? { protocol_registry_path: options.protocolRegistryPath } : {}) })
      }
      // The DB worker commits ALL chunks in ONE transaction, invoking the
      // existing SQLite failover (migrate+replay) on a recoverable write error.
      await invoke("commit_session_delivery", owner, { session_id: runId })
      entry.committed = true
      if (queue.pending()) queue.ack(queue.stageChunk(0, 1).after + queue.pending())
      entry.terminalFrames.length = 0
    }
    const directory = journalDirectory(owner)
    if (typeof directory !== "string") reject("Missing Session journal directory")
    // A failed unlink retains a replayable, idempotent receipt. Never discard
    // this journal on an unsuccessful DB transaction.
    await journalStore().remove(directory, runId)
    entry.journal = undefined
    queues.delete(key(owner, runId))
    settled(owner)
  }
  // Persistence starts ONLY after the native Session finishes; no DB wake from
  // provider deltas or PTY frames. A failed batch keeps its RAM queue intact.
  const sessionFinished = (owner: string, runId: string, autoFlush = true) => {
    const entry = queues.get(key(owner, runId))
    if (!entry || entry.sealed) return
    const timerKey = key(owner, runId), timer = activeFlushTimers.get(timerKey)
    if (timer) clearTimeout(timer)
    activeFlushTimers.delete(timerKey)
    const pending = terminalPending.get(owner)
    if (pending?.length) {
      entry.terminalFrames.push(...pending.splice(0))
      terminalPending.delete(owner)
    }
    entry.sealed = true
    if (autoFlush && options.autoDispatch !== false)
      void flush(owner).catch(() => {}) // never awaited by native or renderer
  }
  const checkpointSession = async (owner: string, runId: string, checkpointOptions: { flush?: boolean } = {}): Promise<void> => {
    const entry = queues.get(key(owner, runId))
    if (!entry) return
    // Projection retains its native lifecycle but has NO durable persistence
    // authority, even when Chat receives the same EOF/checkpoint command.
    if (options.projectionOnly) {
      sessionFinished(owner, runId, false)
      return
    }
    // A retry/flush for a preceding Session must not stage this batch before
    // its caller has published the real handoff/activity boundary.
    if (checkpointOptions.flush === false) entry.flushHeld = true
    sessionFinished(owner, runId, false)
    // Unlike the async SQLite transaction, this durable receipt is a
    // prerequisite for handing the Session RAM back to Desktop.
    await checkpointJournal(owner, entry)
    if (checkpointOptions.flush !== false && options.autoDispatch !== false) void flush(owner).catch(() => {})
  }
  const completedResidentTerminal = (owner: string, streamId: string, cursor: number) => {
    // A terminal can outlive its owning model Session. Its final frame is a
    // separate native EOF boundary, not an excuse to write per PTY frame.
    if ([...queues.values()].some(entry => entry.conversationId === owner && !entry.sealed)) return
    if (!terminalPending.get(owner)?.length) return
    const runId = `terminal-${createHash("sha256").update(key(owner, streamId, cursor)).digest("hex")}`
    const entry = { conversationId: owner, runId, queue: createSessionEventQueue(), sealed: false,
      terminalFrames: [] as { streamId: string; cursor: number; frame: TerminalFrame }[],
      provenThrough: 0, persistedThrough: 0, needsModelProof: true }
    queues.set(key(owner, runId), entry)
    sessionFinished(owner, runId)
  }
  const flush = (owner: string): Promise<void> => {
    if (options.projectionOnly) return Promise.resolve()
    identity(owner)
    const activeEntries = [...queues.values()].filter(e => e.conversationId === owner && !e.sealed
      && e.provenThrough > e.persistedThrough)
    const entries = [...queues.values()].filter(e => e.conversationId === owner && e.sealed && !e.flushHeld
      && (e.journal || e.queue.pending() || e.terminalFrames.length))
    const task = runLane(owner, async () => {
      let firstError: unknown = null
      for (const entry of activeEntries) {
        try { await persistActivePrefix(owner, entry) }
        catch (cause) { firstError ??= cause }
      }
      for (const entry of entries) {
        try { await processQueue(owner, entry) }
        catch (cause) { firstError ??= cause } // a failed Session must not poison later Sessions
      }
      if (firstError !== null) throw firstError
      settled(owner)
    })
    void task.then(() => {
      if (pendingCount(owner)) return
      retryAttempts.delete(owner)
      const timer = retryTimers.get(owner)
      if (timer) clearTimeout(timer)
      retryTimers.delete(owner)
      return undefined
    }, () => {
      // A stalled SQLite worker must never hold the renderer or the next Send.
      // Keep each fsynced journal and retry at bounded backoff until ACK.
      if (disposed || options.autoDispatch === false || retryTimers.has(owner)) return
      const attempt = (retryAttempts.get(owner) ?? 0) + 1
      retryAttempts.set(owner, attempt)
      const delay = Math.min(60000, 2000 * 2 ** Math.min(attempt - 1, 5))
      const timer = setTimeout(() => {
        retryTimers.delete(owner)
        if (!disposed) void flush(owner).catch(() => {})
      }, delay)
      timer.unref?.()
      retryTimers.set(owner, timer)
      return undefined
    })
    return task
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
              const native: NativeCommand = { conversationId, terminalId: frame.terminalId }
              if (frame.kind === "completed") completeCommand(native)
              else for (const call of calls.values())
                if (call.native && nativeKey(call.native) === id
                  || call.natives.some(item => nativeKey(item) === id)) update(call)
              if (!options.projectionOnly) {
                const pending = terminalPending.get(conversationId) ?? []
                pending.push({ streamId: batch.streamId, cursor, frame })
                terminalPending.set(conversationId, pending)
              }
              processedTerminalCursors.set(streamKey, cursor)
            }
            if (options.projectionOnly) {
              const receipt = await invoke("append_terminal_delta", conversationId, {
                stream_id: batch.streamId, cursor, terminal_id: frame.terminalId,
                command_id: 1, bytes_base64: frame.bytesBase64, completed: frame.kind === "completed",
              })
              if (!object(receipt) || typeof receipt.duplicate !== "boolean")
                reject("Invalid terminal frame persistence receipt")
            }
            await inbox.ack(conversationId, cursor)
          }
          if (!options.projectionOnly && batch.frames.some(frame => frame.kind === "completed"))
            completedResidentTerminal(conversationId, batch.streamId, batch.through)
        } finally {
          // Terminal frames are RAM-only until native Session/command completion.
        }
      })
    }
  return {
    sessionBuffer(conversationId: string, runId: string) {
      identity(conversationId); identity(runId)
      const id = key(conversationId, runId)
      let entry = queues.get(id)
      if (!entry) { entry = { conversationId, runId, queue: createSessionEventQueue(), sealed: false,
        terminalFrames: [], provenThrough: 0, persistedThrough: 0,
        needsModelProof: true }; queues.set(id, entry) }
      const queue = entry.queue
      let observeEvent: ((event: ObjectValue) => void) | null = null
      return { observeSessionEvent(listener: (event: ObjectValue) => void) {
        if (observeEvent) reject("Session event observer is already registered")
        observeEvent = listener
      }, markFailedUserMessage(inputId: string) {
        if (disposed || entry.sealed) reject("Cannot mark an already finished Session")
        return queue.markFailedUserMessage(inputId)
      }, push(...events: unknown[]) {
        if (disposed) reject("Dispatcher is disposed")
        // The Session's RAM/projection advances before any asynchronous DB
        // operation. SQLite can fail or never answer after native completion.
        for (const raw of events) {
          if (!object(raw)) continue
          try {
            const commandId = raw.command_id ?? (object(raw.data) ? raw.data.command_id : undefined)
            const delivery = key(runId, raw.kind, uint64(raw.sequence), raw.source, raw.type,
              commandId === undefined || commandId === null ? null : uint64(commandId))
            const eventIdentity = key(conversationId, delivery)
            if (!applied.has(eventIdentity)) {
              applySession(conversationId, runId, raw)
              rememberApplied(eventIdentity)
              // Dispatch each accepted event once to the Host projection.
              // Native proofs and Host backoff receipts use this same lane.
              observeEvent?.(raw)
            }
          } catch (cause) {
            // The original raw event remains in the persistence queue even if
            // this presentation projection fails.
            report(cause, conversationId)
          }
        }
        // Incremental provider fragments have already updated live transcript
        // RAM; only their canonical snapshots are durable. Do not clone,
        // stage or write thousands of throwaway SSE deltas into SQLite.
        if (options.projectionOnly) return 0
        const durable = events.filter(durableSessionEvent)
        const cursor = queue.push(...durable)
        // A new user input can be confirmed by a later Request. Do not
        // persist its event or any following unproven events mid-Session.
        // Existing proved prefixes remain safe and replay-idempotent.
        const base = queue.pending() - durable.length
        durable.forEach((raw, index) => {
          if (!object(raw)) return
          if (raw.source === "host_desktop" && raw.type === "user_message")
            entry.needsModelProof = true
          if (raw.source === "sessions_v2" && raw.type === "model_response_started")
            entry.needsModelProof = false
          if (!entry.needsModelProof) entry.provenThrough = base + index + 1
        })
        scheduleActiveFlush(entry)
        return cursor
      }, readBatch: queue.readBatch, ack: queue.ack, pending: queue.pending }
    },
    sessionFinished,
    checkpointSession,
    flushActive,
    flush,
    flushSession(owner: string, runId: string): Promise<void> {
      if (options.projectionOnly) return Promise.resolve()
      identity(owner); identity(runId)
      const entry = queues.get(key(owner, runId))
      if (entry) {
        if (!entry.sealed || entry.journaling || !entry.journal && (entry.queue.pending() || entry.terminalFrames.length))
          reject("Cannot release a Session checkpoint without its durable receipt")
        entry.flushHeld = false
      }
      return flush(owner)
    },
    async recover(owner: string): Promise<void> {
      if (options.projectionOnly) return
      const directory = journalDirectory(owner)
      if (typeof directory !== "string") reject("Missing Session journal directory")
      for (const journal of await journalStore().read(directory, owner, (cause, filename) => {
        const identifier = key(owner, filename)
        if (reportedUnreadable.has(identifier)) return
        reportedUnreadable.add(identifier)
        report({ source: "desktop_dispatcher", operation: "recover",
          type: "storage_error", message: "Unreadable pending Session commit journal; original retained for manual recovery",
          data: [{ filename, conversationId: owner }],
          causes: [error(cause)] }, owner)
      })) {
        lastJournalTime.set(owner, Math.max(journal.createdAtMs, lastJournalTime.get(owner) ?? 0))
        const id = key(owner, journal.runId)
        if (queues.has(id)) continue
        queues.set(id, { conversationId: owner, runId: journal.runId, sealed: true,
          queue: createSessionEventQueue(), terminalFrames: [], journal,
          provenThrough: 0, persistedThrough: 0, needsModelProof: false })
      }
      // Recovery is synchronous to the caller's history read, but only on
      // startup/open. All original receipts survive a failed retry.
      await flush(owner)
    },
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
    /** Exact active native allocation proof for the UI terminal intervention. */
    ownsActiveTerminalRun(conversationId: string, runId: string, toolCallId: string, terminalId: string): boolean {
      return [...calls.values()].some(call => call.conversationId === conversationId && call.runId === runId
        && call.snapshot.callId === toolCallId && call.snapshot.name === "TerminalRun"
        && call.earlyPipeTerminals.has(terminalId) && call.life.phase === "running" && !call.result
        && (call.native?.terminalId === terminalId || call.natives.some(native => native.terminalId === terminalId))
        && commands.get(nativeKey({ conversationId, terminalId }))?.completed !== true)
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
            const history = await invoke("read_terminal_stream", conversationId, { terminal_id: n.terminalId, command_id: 1 })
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
      for (const timer of retryTimers.values()) clearTimeout(timer)
      retryTimers.clear()
      for (const timer of activeFlushTimers.values()) clearTimeout(timer)
      activeFlushTimers.clear()
      // Session EOF checkpoints must outlive Desktop shutdown even if a DB
      // transaction is stuck. Refuse teardown if no durable receipt exists.
      if (!options.projectionOnly)
        for (const entry of queues.values())
          if (entry.sealed && !entry.committed)
            await checkpointJournal(entry.conversationId, entry)
      disposed = true
      // DB and inbox owners may have unresolved Promises. Disconnecting this
      // dispatcher never waits for SQLite; journals survive the shutdown.
    },
  }
}
