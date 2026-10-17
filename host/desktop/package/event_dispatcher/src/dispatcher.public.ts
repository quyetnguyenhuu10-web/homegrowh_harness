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
  onError?(error: HHError): void
  now?(): number
  /** Disable wake-driven processing when a caller explicitly owns the pump. */
  autoDispatch?: boolean
}
type Call = { conversationId: string; runId: string; snapshot: ToolSnapshot; sourceSequence: bigint;
  row: ToolRow | null; life: LifecycleRow; result?: ResultView; native: NativeCommand | null }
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
  const pendingFinishes = new Map<string, { native: NativeCommand; streamId: string; cursor: number }>()
  const lanes = new Map<string, Promise<void>>()
  const queues = new Map<string, { conversationId: string; runId: string; queue: ReturnType<typeof createSessionEventQueue> }>()
  const suspended = new Map<string, HHError>()
  const failures: HHError[] = []
  const applied = new Set<string>()
  const pendingResults = new Map<string, { runId: string; conversationId: string; event: ObjectValue }[]>()
  const subscriptions = new Set<() => void>()
  let disposed = false
  const now = options.now ?? Date.now
  const error = (cause: unknown) => normalize_error(cause, { source: "desktop_dispatcher", operation: "dispatch" })
  const report = (cause: unknown) => {
    const failure = error(cause)
    failures.push(failure)
    try { options.onError?.(failure) } catch (observer) { failures.push(error(observer)) }
    return failure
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
      history ? { ansiBase64: history.ansiBase64, completed: history.completed } : undefined)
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
  const finishResult = (call: Call, result: ResultView, timestamp?: number) => {
    if (call.result && stable(call.result) !== stable(result)) reject("Tool result changed after completion", [call.snapshot.callId])
    call.result = result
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
      if (call) finishResult(call, parsed.result, Number(uint64(event.timestamp_ms)))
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
    const projected = parser.hasTool(parsed.name) ? parser.project(parsed.name, parsed.arguments) : null
    const call: Call = { conversationId: owner, runId, snapshot: parsed, sourceSequence: BigInt(uint64(event.sequence)),
      result: undefined, native: null,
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
      try { await work() } catch (cause) { const failure = report(cause); suspended.set(owner, failure); throw failure }
    })
    lanes.set(owner, next)
    return next
  }
  const processQueue = async (owner: string, runId: string, queue: ReturnType<typeof createSessionEventQueue>) => {
    for (;;) {
      const batch = queue.readBatch()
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
        if (!applied.has(key(owner, delivery))) { applySession(owner, runId, raw); applied.add(key(owner, delivery)) }
        queue.ack(batch.after + index + 1)
      }
    }
  }
  const flush = (owner: string): Promise<void> => {
    identity(owner)
    return runLane(owner, async () => {
      suspended.delete(owner)
      for (const entry of queues.values()) if (entry.conversationId === owner) await processQueue(owner, entry.runId, entry.queue)
    })
  }
  const completeCommand = (native: NativeCommand) => {
    const id = nativeKey(native), history = commands.get(id)
    if (!history) reject("Completion has no processed command history")
    commands.set(id, { ansiBase64: history.ansiBase64, completed: true })
    for (const call of calls.values()) if (call.native && nativeKey(call.native) === id) {
      call.life = stepLifecycle(call.life, { kind: "delivered", native })
      update(call)
    }
  }
  const dispatchTerminal = async (conversationId: string, inbox: TerminalInbox, automatic = false): Promise<void> => {
      identity(conversationId)
      return runLane(conversationId, async () => {
        if (automatic && suspended.has(conversationId)) return
        if (!automatic) suspended.delete(conversationId)
        const batch = await inbox.readBatch(conversationId)
        if (!Number.isSafeInteger(batch.after) || batch.after < 0 || batch.through !== batch.after + batch.frames.length)
          reject("Invalid terminal batch cursor")
        // An ACK may have committed in the worker while its reply was lost.
        // A subsequent processed cursor is the equivalent positive evidence.
        for (const [id, finish] of pendingFinishes) if (finish.native.conversationId === conversationId
          && finish.streamId === batch.streamId && finish.cursor <= batch.after) {
          completeCommand(finish.native)
          pendingFinishes.delete(id)
        }
        for (const [index, frame] of batch.frames.entries()) {
          if (frame.conversationId !== conversationId) reject("PTY frame belongs to another conversation")
          const cursor = batch.after + index + 1
          await invoke("append_terminal_delta", conversationId, { stream_id: batch.streamId, cursor,
            terminal_id: frame.terminalId, command_id: frame.commandId,
            bytes_base64: frame.bytesBase64, completed: frame.kind === "completed" })
          const history = await invoke("read_terminal_stream", conversationId, { terminal_id: frame.terminalId, command_id: frame.commandId })
          if (!object(history) || typeof history.ansiBase64 !== "string" || typeof history.completed !== "boolean") reject("Invalid terminal history")
          const id = nativeKey(frame), before = commands.get(id)
          commands.set(id, { ansiBase64: history.ansiBase64, completed: before?.completed ?? false })
          const native: NativeCommand = { conversationId, terminalId: frame.terminalId, commandId: frame.commandId }
          if (frame.kind === "completed") pendingFinishes.set(id, { native, streamId: batch.streamId, cursor })
          await inbox.ack(conversationId, cursor)
          if (frame.kind === "completed") { completeCommand(native); pendingFinishes.delete(id); continue }
          for (const call of calls.values()) if (call.native && nativeKey(call.native) === id) {
            update(call)
          }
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
        const cursor = queue.push(...events)
        if (options.autoDispatch !== false && !suspended.has(conversationId)) void runLane(conversationId, async () => {
          if (!suspended.has(conversationId)) await processQueue(conversationId, runId, queue)
        }).catch(() => {})
        return cursor
      }, readBatch: queue.readBatch, ack: queue.ack }
    },
    flush,
    dispatchTerminal: (owner: string, inbox: TerminalInbox) => dispatchTerminal(owner, inbox),
    /** Caller owns connection lifetime; no implicit reconnect or retry. */
    connectTerminal(inbox: TerminalInbox) {
      if (!inbox.subscribe) reject("Inbox has no availability subscription")
      const stop = inbox.subscribe(owner => {
        if (suspended.has(owner)) return
        void dispatchTerminal(owner, inbox, true).catch(() => {})
      })
      subscriptions.add(stop)
      return () => { stop(); subscriptions.delete(stop) }
    },
    rows(conversationId: string): ToolRow[] {
      return [...calls.values()].flatMap(c => c.conversationId === conversationId && c.row ? [structuredClone(c.row)] : [])
    },
    /** Native resources created by this run, independent of loaded UI/history. */
    nativeCommands(conversationId: string, runId: string): NativeCommand[] {
      return [...calls.values()].flatMap(c => c.conversationId === conversationId && c.runId === runId && c.native
        ? [structuredClone(c.native)] : [])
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
        for (const call of calls.values()) if (call.conversationId === conversationId && call.native) {
          const n = call.native
          const history = await invoke("read_terminal_stream", conversationId, { terminal_id: n.terminalId, command_id: n.commandId })
          if (!object(history) || typeof history.ansiBase64 !== "string" || typeof history.completed !== "boolean") reject("Invalid historical terminal stream")
          commands.set(nativeKey(n), { ansiBase64: history.ansiBase64, completed: history.completed })
          if (history.completed) call.life = stepLifecycle(call.life, { kind: "delivered", native: n })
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
      await Promise.allSettled(lanes.values())
    },
  }
}
