import { createHash } from "node:crypto"
import { normalize_error, type HHError } from "@hh/error-contract"
import { createToolStatusParser, object, stepLifecycle, uint64 } from "@hh/tool-status"
import type { LifecycleRow, NativeCommand, ObjectValue, ResultView, ToolSnapshot, ToolResult } from "@hh/tool-status"

export type ToolRow = {
  type: "tool"; id: string; name: string; callId: string; sendId?: string;
  payload: ObjectValue;
  lifecycle: { status: "running" | "completed"; startedAtMs: number; finishedAtMs?: number }
}
export type TerminalFrame = NativeCommand & {
  kind: "output" | "completed"; bytesBase64: string
}
export type TerminalBatch = {
  streamId: string; after: number; through: number; frames: TerminalFrame[]
}
export type TerminalInbox = {
  readBatch(conversationId: string): Promise<TerminalBatch>
  ack(conversationId: string, cursor: number): Promise<void>
  subscribe?(listener: (conversationId: string) => void): () => void
}
export type ToolHistory = {
  events: readonly { sendId: string; event: ObjectValue }[]
  terminals?: readonly { terminalId: string; ansiBase64: string; completed: boolean }[]
}
export type ToolPresentationOptions = {
  document: unknown
  ui?: {
    bufferFor(conversationId: string): {
      snapshot(): readonly unknown[]
      update(id: string, row: ToolRow): unknown
    } | null
    onToolReady?(conversationId: string, row: ToolRow): void
  }
  onError?(error: HHError, conversationId?: string): void
  now?(): number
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
export function toolRowId(conversationId: string, sendId: string,
  turnId: string, callId: string): string {
  return `tool-${createHash("sha256")
    .update(key(conversationId, sendId, turnId, callId)).digest("hex")}`
}
const nativeKey = (native: NativeCommand) => key(native.conversationId, native.terminalId)
const stable = (value: unknown): string => JSON.stringify(value, (_k, v: unknown) =>
  typeof v === "bigint" ? { $uint64: String(v) }
    : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
function reject(message: string, data: unknown[] = []): never {
  throw { source: "tool_presentation_dispatcher", operation: "dispatch",
    type: "protocol_error", message, data, causes: [] } satisfies HHError
}
function identity(value: string) {
  if (typeof value !== "string" || !value) reject("Missing conversation or send identity")
}

/** Chat owns ephemeral tool projection and terminal display buffers.
 * Root owns durable Session events, terminal history and all persistence.
 * The caller explicitly supplies prior events when hydrating a new projection. */
export function createToolPresentationDispatcher(options: ToolPresentationOptions) {
  const parser = createToolStatusParser(options.document)
  const calls = new Map<string, Call>()
  const commands = new Map<string, History>()
  const terminalLanes = new Map<string, Promise<void>>()
  const processedTerminalCursors = new Map<string, number>()
  const failures: HHError[] = []
  const applied = new Set<string>()
  const pendingResults = new Map<string, { runId: string; conversationId: string; event: ObjectValue }[]>()
  const userInputs = new Map<string, Map<string, ObjectValue>>()
  const observers = new Map<string, (event: ObjectValue) => void>()
  const subscriptions = new Set<() => void>()
  let disposed = false
  const now = options.now ?? Date.now
  const error = (cause: unknown) =>
    normalize_error(cause, { source: "tool_presentation_dispatcher", operation: "dispatch" })
  const report = (cause: unknown, owner?: string) => {
    const failure = error(cause)
    failures.push(failure)
    try { options.onError?.(failure, owner) } catch (observer) { failures.push(error(observer)) }
    return failure
  }
  const rememberApplied = (eventIdentity: string) => {
    applied.add(eventIdentity)
    if (applied.size > 16384) {
      const oldest = applied.values().next().value
      if (oldest !== undefined) applied.delete(oldest)
    }
  }
  const eventIdentity = (owner: string, sendId: string, event: ObjectValue) => {
    const commandId = event.command_id ??
      (object(event.data) ? event.data.command_id : undefined)
    const delivery = key(sendId, event.kind, uint64(event.sequence), event.source,
      event.type, commandId === undefined || commandId === null
        ? null : uint64(commandId))
    return key(owner, delivery)
  }
  const rememberUserInput = (owner: string, sendId: string, event: ObjectValue) => {
    if (event.source !== "host_desktop" || event.type !== "user_message"
      || !object(event.data) || typeof event.data.input_id !== "string") return
    const bufferKey = key(owner, sendId)
    const inputs = userInputs.get(bufferKey) ?? new Map<string, ObjectValue>()
    inputs.set(event.data.input_id, event)
    userInputs.set(bufferKey, inputs)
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
  const completeCommand = (native: NativeCommand) => {
    const id = nativeKey(native), history = commands.get(id)
    if (!history) reject("Completion has no processed command history")
    commands.set(id, { ansiBase64: history.ansiBase64, completed: true })
    for (const call of calls.values()) {
      if (call.native && nativeKey(call.native) === id) {
        call.life = stepLifecycle(call.life, { kind: "delivered", native })
        update(call)
      } else if (call.natives.some(item => nativeKey(item) === id)) {
        if (batchComplete(call)) call.life = { ...call.life, phase: "completed" }
        update(call)
      }
    }
  }
  const terminalLane = (owner: string, work: () => Promise<void>) => {
    const current = (terminalLanes.get(owner) ?? Promise.resolve()).catch(() => {}).then(work)
    terminalLanes.set(owner, current)
    return current
  }
  const dispatchTerminal = (owner: string, inbox: TerminalInbox): Promise<void> => {
    identity(owner)
    return terminalLane(owner, async () => {
      if (disposed) reject("Dispatcher is disposed")
      const batch = await inbox.readBatch(owner)
      if (typeof batch.streamId !== "string" || !batch.streamId
        || !Number.isSafeInteger(batch.after) || batch.after < 0
        || batch.through !== batch.after + batch.frames.length)
        reject("Invalid terminal batch cursor")
      const streamKey = key(owner, batch.streamId)
      for (const [index, frame] of batch.frames.entries()) {
        if (frame.conversationId !== owner) reject("PTY frame belongs to another conversation")
        const cursor = batch.after + index + 1
        if (cursor > (processedTerminalCursors.get(streamKey) ?? 0)) {
          const id = nativeKey(frame), history = commands.get(id)
          const bytes = frame.bytesBase64
            ? Buffer.from(frame.bytesBase64, "base64") : Buffer.alloc(0)
          const previous = history?.ansiBase64
            ? Buffer.from(history.ansiBase64, "base64") : Buffer.alloc(0)
          // Decode before joining: Base64 fragments may end between UTF-8 bytes.
          const combined = bytes.length
            ? Buffer.concat([previous, bytes]).toString("base64")
            : history?.ansiBase64 ?? ""
          commands.set(id, {
            ansiBase64: combined,
            completed: history?.completed === true || frame.kind === "completed",
          })
          const native: NativeCommand = { conversationId: owner, terminalId: frame.terminalId }
          if (frame.kind === "completed") completeCommand(native)
          else for (const call of calls.values())
            if (call.native && nativeKey(call.native) === id
              || call.natives.some(item => nativeKey(item) === id)) update(call)
          processedTerminalCursors.set(streamKey, cursor)
        }
        await inbox.ack(owner, cursor)
      }
    })
  }
  return {
    sessionBuffer(owner: string, sendId: string) {
      identity(owner); identity(sendId)
      const bufferKey = key(owner, sendId)
      return {
        observeSessionEvent(listener: (event: ObjectValue) => void) {
          if (observers.has(bufferKey)) reject("Session event observer is already registered")
          observers.set(bufferKey, listener)
        },
        push(...events: unknown[]): number {
          if (disposed) reject("Dispatcher is disposed")
          let accepted = 0
          for (const event of events) {
            if (!object(event)) continue
            try {
              const id = eventIdentity(owner, sendId, event)
              if (applied.has(id)) continue
              applySession(owner, sendId, event)
              rememberApplied(id)
              rememberUserInput(owner, sendId, event)
              observers.get(bufferKey)?.(event)
              accepted++
            } catch (cause) { report(cause, owner) }
          }
          return accepted
        },
        markFailedUserMessage(inputId: string): boolean {
          if (disposed) reject("Dispatcher is disposed")
          identity(inputId)
          const event = userInputs.get(bufferKey)?.get(inputId)
          if (!event || !object(event.data)) return false
          event.data = { ...event.data, user_message_failed: true,
            user_message_failure_stage: "before_request" }
          return true
        },
      }
    },
    dispatchTerminal,
    /** Chat's native inbox has already been read and will be acknowledged by
     * its physical owner after this projection succeeds. */
    terminal(owner: string, batch: TerminalBatch): Promise<void> {
      return dispatchTerminal(owner, {
        readBatch: async () => batch,
        ack: async () => {},
      })
    },
    connectTerminal(inbox: TerminalInbox) {
      if (!inbox.subscribe) reject("Inbox has no availability subscription")
      const stop = inbox.subscribe(owner => {
        void dispatchTerminal(owner, inbox).catch(cause => { report(cause, owner) })
      })
      subscriptions.add(stop)
      return () => { stop(); subscriptions.delete(stop) }
    },
    rows(owner: string): ToolRow[] {
      return [...calls.values()].flatMap(c => c.conversationId === owner && c.row
        ? [structuredClone(c.row)] : [])
    },
    nativeCommands(owner: string, sendId: string): NativeCommand[] {
      return [...calls.values()].flatMap(c => c.conversationId === owner && c.runId === sendId
        ? [...(c.native ? [structuredClone(c.native)] : []),
          ...c.natives.map(({ index: _index, ...native }) => structuredClone(native))] : [])
    },
    ownsActiveTerminalRun(owner: string, sendId: string, callId: string, terminalId: string): boolean {
      return [...calls.values()].some(call => call.conversationId === owner && call.runId === sendId
        && call.snapshot.callId === callId && call.snapshot.name === "TerminalRun"
        && call.earlyPipeTerminals.has(terminalId) && call.life.phase === "running" && !call.result
        && (call.native?.terminalId === terminalId || call.natives.some(n => n.terminalId === terminalId))
        && commands.get(nativeKey({ conversationId: owner, terminalId }))?.completed !== true)
    },
    refresh(owner: string) {
      for (const call of calls.values()) if (call.conversationId === owner) publish(call)
    },
    async restore(owner: string, history?: ToolHistory): Promise<ToolRow[]> {
      identity(owner)
      if (disposed) reject("Dispatcher is disposed")
      if (history) {
        if (!Array.isArray(history.events) || history.terminals !== undefined
          && !Array.isArray(history.terminals)) reject("Invalid tool presentation history")
        for (const entry of history.events) {
          if (!entry || typeof entry.sendId !== "string" || !object(entry.event))
            reject("Invalid tool presentation event")
          const id = eventIdentity(owner, entry.sendId, entry.event)
          if (applied.has(id)) continue
          applySession(owner, entry.sendId, entry.event, true)
          rememberApplied(id)
          rememberUserInput(owner, entry.sendId, entry.event)
        }
        for (const terminal of history.terminals ?? []) {
          if (!terminal || typeof terminal.terminalId !== "string"
            || typeof terminal.ansiBase64 !== "string" || typeof terminal.completed !== "boolean")
            reject("Invalid tool presentation terminal")
          commands.set(nativeKey({ conversationId: owner, terminalId: terminal.terminalId }), {
            ansiBase64: terminal.ansiBase64, completed: terminal.completed,
          })
          if (terminal.completed) {
            for (const call of calls.values()) {
              if (call.conversationId !== owner) continue
              if (call.native && call.native.terminalId === terminal.terminalId)
                call.life = stepLifecycle(call.life, { kind: "delivered", native: call.native })
              if (batchComplete(call)) call.life = { ...call.life, phase: "completed" }
              update(call)
            }
          }
        }
      }
      return [...calls.values()].flatMap(c => c.conversationId === owner && c.row
        ? [structuredClone(c.row)] : [])
    },
    errors: () => failures.slice(),
    async dispose(): Promise<void> {
      disposed = true
      for (const stop of subscriptions) stop()
      subscriptions.clear()
      observers.clear()
      pendingResults.clear()
      userInputs.clear()
      calls.clear()
      commands.clear()
      applied.clear()
      terminalLanes.clear()
      processedTerminalCursors.clear()
    },
  }
}
