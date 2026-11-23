import { createHash } from "node:crypto"
import { normalize_error, type HHError } from "@hh/error-contract"
import { createSessionEventQueue } from "./session_event_queue.js"

export { createSessionEventQueue } from "./session_event_queue.js"

type Data = Record<string, unknown>
const object = (v: unknown): v is Data => typeof v === "object" && v !== null && !Array.isArray(v)
const key = (...parts: unknown[]) => JSON.stringify(parts)
const identity = (value: string) => { if (!value) reject("Missing conversation or run identity") }
function reject(message: string, data: unknown[] = []): never {
  throw { source: "desktop_dispatcher", operation: "dispatch", type: "protocol_error",
    message, data, causes: [] } satisfies HHError
}
function uint64(value: unknown): string {
  if (!(typeof value === "bigint" || typeof value === "number" && Number.isSafeInteger(value)
    || typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)))
    reject("Invalid uint64 identity", [value])
  const n = BigInt(value as bigint | number | string)
  if (n < 0n || n > 18446744073709551615n) reject("uint64 identity out of range", [String(value)])
  return n.toString()
}

/** Only canonical events and diagnostics become durable history. */
export function durableSessionEvent(event: unknown): boolean {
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

/** The stable identity is shared with the Chat projection, but generated here. */
export function toolRowId(conversationId: string, runId: string, turnId: string, callId: string): string {
  return `tool-${createHash("sha256").update(key(conversationId, runId, turnId, callId)).digest("hex")}`
}

export type DatabaseHandle = { invoke(name: string, input: Data): Promise<{ value: unknown; error: unknown }> }
export type TerminalFrame = { conversationId: string; terminalId: string;
  kind: "output" | "completed"; bytesBase64: string }
export type TerminalInbox = {
  readBatch(conversationId: string): Promise<{ streamId: string; after: number; through: number; frames: TerminalFrame[] }>
  ack(conversationId: string, cursor: number): Promise<void>
  subscribe?(listener: (conversationId: string) => void): () => void
}
export type SessionCommitJournal = { version: 1; owner: string; runId: string; createdAtMs: number;
  events: unknown[]; terminalFrames: { streamId: string; cursor: number; frame: TerminalFrame }[] }
export type SessionJournalPort = {
  write(directory: string, record: SessionCommitJournal,
    normalizeError: (cause: unknown, context: { source: string; operation: string; data: unknown[] }) => HHError): Promise<void>
  read(directory: string, owner: string,
    onInvalid?: (error: unknown, filename: string) => void): Promise<SessionCommitJournal[]>
  remove(directory: string, runId: string): Promise<void>
}
export type SessionPersistenceOptions = {
  database: DatabaseHandle
  journal: SessionJournalPort
  locateConversation(conversationId: string): { directory: string; file: string }
  journalDirectory?(conversationId: string): string
  protocolRegistryPath?: string
  onError?(error: HHError, conversationId?: string): void
  onPersistence?(conversationId: string, pending: number, failure: HHError | null): void
  now?(): number
  autoDispatch?: boolean
}

type SessionQueue = { conversationId: string; runId: string; queue: ReturnType<typeof createSessionEventQueue>;
  sealed: boolean; terminalFrames: { streamId: string; cursor: number; frame: TerminalFrame }[];
  journal?: SessionCommitJournal; journaling?: Promise<SessionCommitJournal | null>;
  committed?: boolean; flushHeld?: boolean; provenThrough: number;
  persistedThrough: number; needsModelProof: boolean }
type TerminalOwnership = { conversationId: string; runId: string; callId: string;
  name: string; arguments: Data; started: Set<string>; completed: Set<string>;
  nativeIds: Set<string>; commandIndexes: Map<number, string>;
  result: boolean; snapshotSequence: bigint }

/** Root owns the only SQLite delivery lane. ToolStatus parsing and tool-row UI
 * state belong to Chat and never execute in this package. */
export function createSessionPersistenceDispatcher(options: SessionPersistenceOptions) {
  const queues = new Map<string, SessionQueue>()
  const lanes = new Map<string, Promise<void>>()
  const terminalLanes = new Map<string, Promise<void>>()
  const processedTerminalCursors = new Map<string, number>()
  const terminalPending = new Map<string, { streamId: string; cursor: number; frame: TerminalFrame }[]>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const retryAttempts = new Map<string, number>()
  const activeFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const lastJournalTime = new Map<string, number>()
  const reportedUnreadable = new Set<string>()
  const applied = new Set<string>()
  const failures: HHError[] = []
  const subscriptions = new Set<() => void>()
  const terminals = new Map<string, TerminalOwnership>()
  let disposed = false
  const error = (cause: unknown) => normalize_error(cause, { source: "desktop_dispatcher", operation: "dispatch" })
  const report = (cause: unknown, owner?: string) => {
    const failure = error(cause)
    failures.push(failure)
    try { options.onError?.(failure, owner) } catch (observer) { failures.push(error(observer)) }
    return failure
  }
  const pendingCount = (owner: string) => [...queues.values()].filter(q => q.conversationId === owner)
    .reduce((sum, q) => sum + (q.journal ? q.journal.events.length + q.journal.terminalFrames.length
      : q.queue.pending() + q.terminalFrames.length), terminalPending.get(owner)?.length ?? 0)
  const persistence = (owner: string, failure: HHError | null) => {
    try { options.onPersistence?.(owner, pendingCount(owner), failure) }
    catch (cause) { report(cause, owner) }
  }
  const settled = (owner: string) => { if (!pendingCount(owner)) persistence(owner, null) }
  const location = (owner: string) => {
    identity(owner)
    const result = options.locateConversation(owner)
    if (!result?.directory || !result.file) reject("Missing conversation database location", [owner])
    return result
  }
  const journalDirectory = (owner: string): string => {
    const directory = options.journalDirectory?.(owner) ?? location(owner).directory
    if (!directory) reject("Missing local Session journal directory")
    return directory
  }
  const invoke = async (name: string, owner: string, args: Data = {}) => {
    const result = await options.database.invoke(name, { ...location(owner), ...args })
    if (!object(result) || !("error" in result)) reject("Database returned no Result envelope")
    if (result.error !== null) throw result.error
    return result.value
  }
  const deliveryFor = (runId: string, raw: unknown) => {
    if (!object(raw)) reject("Session buffer contains a non-object event")
    const refs = Array.isArray(raw.references) ? raw.references : []
    const event = { ...raw, references: [...refs.filter(r => !object(r) || r.type !== "desktop_run_id"),
      { type: "desktop_run_id", value: runId }] }
    const commandId = raw.command_id ?? (object(raw.data) ? raw.data.command_id : undefined)
    const delivery = key(runId, raw.kind, uint64(raw.sequence), raw.source, raw.type,
      commandId === undefined || commandId === null ? null : uint64(commandId))
    return { delivery_id: createHash("sha256").update(delivery).digest("hex"), event }
  }
  const runLane = (owner: string, work: () => Promise<void>): Promise<void> => {
    const next = (lanes.get(owner) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (disposed) reject("Dispatcher is disposed")
      try { await work() } catch (cause) {
        const failure = report(cause, owner)
        persistence(owner, failure)
        throw failure
      }
    })
    lanes.set(owner, next)
    void next.catch(() => {})
    return next
  }
  const scheduleRetry = (owner: string) => {
    if (disposed || options.autoDispatch === false || retryTimers.has(owner)) return
    const attempt = (retryAttempts.get(owner) ?? 0) + 1
    retryAttempts.set(owner, attempt)
    const timer = setTimeout(() => {
      retryTimers.delete(owner)
      if (!disposed) void flush(owner).catch(() => {})
    }, Math.min(60000, 2000 * 2 ** Math.min(attempt - 1, 5)))
    timer.unref?.()
    retryTimers.set(owner, timer)
  }
  const persistActivePrefix = async (owner: string, entry: SessionQueue) => {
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
    if (!entry || entry.sealed || entry.provenThrough <= entry.persistedThrough) return Promise.resolve()
    const task = runLane(owner, () => persistActivePrefix(owner, entry))
    void task.catch(() => { scheduleRetry(owner) })
    return task
  }
  const scheduleActiveFlush = (entry: SessionQueue) => {
    if (disposed || entry.sealed || options.autoDispatch === false
      || entry.provenThrough <= entry.persistedThrough) return
    const id = key(entry.conversationId, entry.runId)
    if (activeFlushTimers.has(id)) return
    const delay = entry.provenThrough - entry.persistedThrough >= 128 ? 0 : 1500
    const timer = setTimeout(() => {
      activeFlushTimers.delete(id)
      if (!disposed && !entry.sealed)
        void flushActive(entry.conversationId, entry.runId).catch(() => {})
    }, delay)
    timer.unref?.()
    activeFlushTimers.set(id, timer)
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
    const record: SessionCommitJournal = { version: 1, owner, runId: entry.runId,
      createdAtMs, events, terminalFrames: structuredClone(entry.terminalFrames) }
    const pending = options.journal.write(journalDirectory(owner), record, normalize_error).then(() => {
      entry.journal = record
      return record
    }).finally(() => { if (entry.journaling === pending) entry.journaling = undefined })
    entry.journaling = pending
    return pending
  }
  const processQueue = async (owner: string, entry: SessionQueue) => {
    const journal = await checkpointJournal(owner, entry)
    if (!journal) return
    const { runId, queue } = entry
    if (!entry.committed) {
      const count = journal.events.length, frames = journal.terminalFrames
      const chunks = Math.max(Math.ceil(count / 128), Math.ceil(frames.length / 64))
      for (let index = 0; index < chunks; index++) {
        const deliveries = journal.events.slice(index * 128, index * 128 + 128)
          .map(raw => deliveryFor(runId, raw))
        await invoke("stage_session_delivery_chunk", owner, {
          session_id: runId, chunk_index: index, deliveries,
          terminals: frames.slice(index * 64, index * 64 + 64).map(({ streamId, cursor, frame }) => ({
            stream_id: streamId, cursor, terminal_id: frame.terminalId, command_id: 1,
            bytes_base64: frame.bytesBase64, completed: frame.kind === "completed",
          })),
          ...(options.protocolRegistryPath ? { protocol_registry_path: options.protocolRegistryPath } : {}),
        })
      }
      await invoke("commit_session_delivery", owner, { session_id: runId })
      entry.committed = true
      if (queue.pending()) queue.ack(queue.stageChunk(0, 1).after + queue.pending())
      entry.terminalFrames.length = 0
    }
    await options.journal.remove(journalDirectory(owner), runId)
    entry.journal = undefined
    queues.delete(key(owner, runId))
    settled(owner)
  }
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
    if (autoFlush && options.autoDispatch !== false) void flush(owner).catch(() => {})
  }
  const checkpointSession = async (owner: string, runId: string,
    checkpointOptions: { flush?: boolean } = {}): Promise<void> => {
    const entry = queues.get(key(owner, runId))
    if (!entry) return
    if (checkpointOptions.flush === false) entry.flushHeld = true
    sessionFinished(owner, runId, false)
    await checkpointJournal(owner, entry)
    if (checkpointOptions.flush !== false && options.autoDispatch !== false)
      void flush(owner).catch(() => {})
  }
  const completedResidentTerminal = (owner: string, streamId: string, cursor: number) => {
    if ([...queues.values()].some(entry => entry.conversationId === owner && !entry.sealed)) return
    if (!terminalPending.get(owner)?.length) return
    const runId = `terminal-${createHash("sha256").update(key(owner, streamId, cursor)).digest("hex")}`
    const entry: SessionQueue = { conversationId: owner, runId, queue: createSessionEventQueue(),
      sealed: false, terminalFrames: [], provenThrough: 0, persistedThrough: 0, needsModelProof: true }
    queues.set(key(owner, runId), entry)
    sessionFinished(owner, runId)
  }
  const flush = (owner: string): Promise<void> => {
    identity(owner)
    const active = [...queues.values()].filter(q => q.conversationId === owner && !q.sealed
      && q.provenThrough > q.persistedThrough)
    const finished = [...queues.values()].filter(q => q.conversationId === owner && q.sealed
      && !q.flushHeld && (q.journal || q.queue.pending() || q.terminalFrames.length))
    const task = runLane(owner, async () => {
      let firstError: unknown = null
      for (const entry of active) {
        try { await persistActivePrefix(owner, entry) } catch (cause) { firstError ??= cause }
      }
      for (const entry of finished) {
        try { await processQueue(owner, entry) } catch (cause) { firstError ??= cause }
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
    }, () => { scheduleRetry(owner) })
    return task
  }

  // Only original native allocations/results are inspected for resource
  // ownership. This has no dependency on the ToolStatus document or renderer.
  const terminalCall = (owner: string, runId: string, callId: string, sequence: bigint) =>
    [...terminals.values()].filter(t => t.conversationId === owner && t.runId === runId
      && t.callId === callId && t.snapshotSequence < sequence && !t.result)
      .sort((a, b) => a.snapshotSequence < b.snapshotSequence ? 1 : -1)[0]
  const bindResultTerminals = (call: TerminalOwnership, rawResult: unknown) => {
    if (!object(rawResult)) return
    let body: unknown = rawResult.content
    if (Array.isArray(body)) {
      body = body.find(item => object(item) && item.type === "input_text" && typeof item.text === "string")
      body = object(body) ? body.text : undefined
    }
    if (typeof body === "string") {
      try { body = JSON.parse(body) } catch { return }
    }
    if (!object(body) || !Array.isArray(body.results)) return
    for (const result of body.results) {
      if (!object(result) || !object(result.value)) continue
      const value = result.value
      const candidates = value.batch === true && Array.isArray(value.commands)
        ? value.commands : [value]
      for (const candidate of candidates) {
        if (!object(candidate)) continue
        const terminalId = candidate.terminalId ?? candidate.terminal_id ?? value.terminalId
        if (typeof terminalId === "string" && terminalId.startsWith("term-"))
          call.nativeIds.add(terminalId)
      }
    }
  }
  const trackTerminal = (owner: string, runId: string, event: Data) => {
    if (event.source !== "sessions_v2" || !object(event.data)) return
    const data = event.data
    if ((event.type === "tool_snapshot" || event.type === "tool_batch_snapshot") && object(data.tool_call)
      && typeof data.tool_call.id === "string" && object(data.tool_call.function)
      && ["TerminalRun", "TerminalWrite"].includes(String(data.tool_call.function.name))) {
      const sequence = BigInt(uint64(event.sequence))
      const id = key(owner, runId, data.tool_call.id, sequence.toString())
      let argumentsValue: unknown = data.tool_call.function.arguments
      if (typeof argumentsValue === "string") {
        try { argumentsValue = JSON.parse(argumentsValue) } catch { argumentsValue = null }
      }
      if (!terminals.has(id)) terminals.set(id, { conversationId: owner, runId,
        callId: data.tool_call.id, name: String(data.tool_call.function.name),
        arguments: object(argumentsValue) ? argumentsValue : {},
        started: new Set(), completed: new Set(), nativeIds: new Set(), commandIndexes: new Map(),
        result: false, snapshotSequence: sequence })
    }
    if (event.type === "terminal_started") {
      if (typeof data.tool_call_id !== "string" || !data.tool_call_id
        || typeof data.terminal_id !== "string" || !data.terminal_id.startsWith("term-")
        || data.pty !== false || data.command_index !== undefined
          && (!Number.isSafeInteger(data.command_index) || (data.command_index as number) < 0))
        reject("Malformed native terminal start identity")
      const found = terminalCall(owner, runId, data.tool_call_id, BigInt(uint64(event.sequence)))
      if (!found || found.name !== "TerminalRun")
        reject("Terminal start has no active TerminalRun snapshot", [data.tool_call_id])
      const batch = Array.isArray(found.arguments.commands)
      if (batch && (typeof data.command_index !== "number"
        || data.command_index >= (found.arguments.commands as unknown[]).length))
        reject("Terminal batch start has no command index")
      if (batch) {
        const index = data.command_index as number
        const previous = found.commandIndexes.get(index)
        if (previous && previous !== data.terminal_id)
          reject("Terminal command index changed identity")
        if (!previous && found.nativeIds.has(data.terminal_id))
          reject("Duplicate native terminal in one batch")
        found.commandIndexes.set(index, data.terminal_id)
      }
      if (!batch && found.nativeIds.size && !found.nativeIds.has(data.terminal_id))
        reject("Terminal command changed identity before result")
      if (found.nativeIds.has(data.terminal_id) && !found.started.has(data.terminal_id))
        reject("Terminal command changed identity before result")
      found.nativeIds.add(data.terminal_id)
      found.started.add(data.terminal_id)
    }
    if ((event.type === "tool_result" || event.type === "tool_batch_result")
      && typeof data.call_id === "string") {
      const found = terminalCall(owner, runId, data.call_id, BigInt(uint64(event.sequence)))
      if (found) {
        bindResultTerminals(found, data.result)
        found.result = true
      }
    }
  }
  const dispatchTerminal = (owner: string, inbox: TerminalInbox): Promise<void> => {
    identity(owner)
    const work = async () => {
      const batch = await inbox.readBatch(owner)
      if (!Number.isSafeInteger(batch.after) || batch.after < 0
        || batch.through !== batch.after + batch.frames.length) reject("Invalid terminal batch cursor")
      const streamKey = key(owner, batch.streamId)
      for (const [index, frame] of batch.frames.entries()) {
        if (frame.conversationId !== owner) reject("PTY frame belongs to another conversation")
        const cursor = batch.after + index + 1
        if (cursor > (processedTerminalCursors.get(streamKey) ?? 0)) {
          if (frame.kind === "completed")
            for (const terminal of terminals.values())
              if (terminal.conversationId === owner && terminal.nativeIds.has(frame.terminalId))
                terminal.completed.add(frame.terminalId)
          const pending = terminalPending.get(owner) ?? []
          pending.push({ streamId: batch.streamId, cursor, frame })
          terminalPending.set(owner, pending)
          processedTerminalCursors.set(streamKey, cursor)
        }
        await inbox.ack(owner, cursor)
      }
      if (batch.frames.some(frame => frame.kind === "completed"))
        completedResidentTerminal(owner, batch.streamId, batch.through)
    }
    const next = (terminalLanes.get(owner) ?? Promise.resolve()).catch(() => {}).then(work)
    terminalLanes.set(owner, next)
    return next
  }

  return {
    sessionBuffer(conversationId: string, runId: string) {
      identity(conversationId); identity(runId)
      const id = key(conversationId, runId)
      let entry = queues.get(id)
      if (!entry) {
        entry = { conversationId, runId, queue: createSessionEventQueue(), sealed: false,
          terminalFrames: [], provenThrough: 0, persistedThrough: 0, needsModelProof: true }
        queues.set(id, entry)
      }
      const current = entry
      const queue = current.queue
      let observer: ((event: Data) => void) | null = null
      return {
        observeSessionEvent(listener: (event: Data) => void) {
          if (observer) reject("Session event observer is already registered")
          observer = listener
        },
        markFailedUserMessage: queue.markFailedUserMessage,
        push(...events: unknown[]) {
          if (disposed) reject("Dispatcher is disposed")
          for (const raw of events) {
            if (!object(raw)) continue
            try {
              const commandId = raw.command_id ?? (object(raw.data) ? raw.data.command_id : undefined)
              const delivery = key(runId, raw.kind, uint64(raw.sequence), raw.source, raw.type,
                commandId === undefined || commandId === null ? null : uint64(commandId))
              const eventIdentity = key(conversationId, delivery)
              if (!applied.has(eventIdentity)) {
                trackTerminal(conversationId, runId, raw)
                applied.add(eventIdentity)
                if (applied.size > 16384) applied.delete(applied.values().next().value!)
                observer?.(raw)
              }
            } catch (cause) { report(cause, conversationId) }
          }
          const durable = events.filter(durableSessionEvent)
          const cursor = queue.push(...durable)
          const base = queue.pending() - durable.length
          durable.forEach((raw, index) => {
            if (!object(raw)) return
            if (raw.source === "host_desktop" && raw.type === "user_message") current.needsModelProof = true
            if (raw.source === "sessions_v2" && raw.type === "model_response_started")
              current.needsModelProof = false
            if (!current.needsModelProof) current.provenThrough = base + index + 1
          })
          scheduleActiveFlush(current)
          return cursor
        },
        readBatch: queue.readBatch, ack: queue.ack, pending: queue.pending,
      }
    },
    sessionFinished, checkpointSession, flushActive, flush,
    flushSession(owner: string, runId: string): Promise<void> {
      identity(owner); identity(runId)
      const entry = queues.get(key(owner, runId))
      if (entry) {
        if (!entry.sealed || entry.journaling || !entry.journal
          && (entry.queue.pending() || entry.terminalFrames.length))
          reject("Cannot release a Session checkpoint without its durable receipt")
        entry.flushHeld = false
      }
      return flush(owner)
    },
    async recover(owner: string): Promise<void> {
      const directory = journalDirectory(owner)
      for (const journal of await options.journal.read(directory, owner, (cause, filename) => {
        const identifier = key(owner, filename)
        if (reportedUnreadable.has(identifier)) return
        reportedUnreadable.add(identifier)
        report({ source: "desktop_dispatcher", operation: "recover", type: "storage_error",
          message: "Unreadable pending Session commit journal; original retained for manual recovery",
          data: [{ filename, conversationId: owner }], causes: [error(cause)] }, owner)
      })) {
        lastJournalTime.set(owner, Math.max(journal.createdAtMs, lastJournalTime.get(owner) ?? 0))
        const id = key(owner, journal.runId)
        if (queues.has(id)) continue
        queues.set(id, { conversationId: owner, runId: journal.runId, sealed: true,
          queue: createSessionEventQueue(), terminalFrames: [], journal,
          provenThrough: 0, persistedThrough: 0, needsModelProof: false })
      }
      await flush(owner)
    },
    dispatchTerminal,
    connectTerminal(inbox: TerminalInbox) {
      if (!inbox.subscribe) reject("Inbox has no availability subscription")
      const stop = inbox.subscribe(owner => { void dispatchTerminal(owner, inbox).catch(cause => report(cause, owner)) })
      subscriptions.add(stop)
      return () => { stop(); subscriptions.delete(stop) }
    },
    nativeCommands(conversationId: string, runId: string) {
      return [...terminals.values()].filter(t => t.conversationId === conversationId && t.runId === runId
      ).flatMap(t => [...t.nativeIds].map(terminalId => ({ conversationId, terminalId })))
    },
    ownsActiveTerminalRun(conversationId: string, runId: string, toolCallId: string, terminalId: string) {
      return [...terminals.values()].some(t => t.conversationId === conversationId && t.runId === runId
        && t.callId === toolCallId && t.nativeIds.has(terminalId) && t.name === "TerminalRun"
        && t.started.has(terminalId) && !t.result && !t.completed.has(terminalId))
    },
    errors: () => failures.slice(),
    async dispose() {
      for (const stop of subscriptions) stop()
      subscriptions.clear()
      for (const timer of retryTimers.values()) clearTimeout(timer)
      retryTimers.clear()
      for (const timer of activeFlushTimers.values()) clearTimeout(timer)
      activeFlushTimers.clear()
      for (const entry of queues.values()) if (entry.sealed && !entry.committed)
        await checkpointJournal(entry.conversationId, entry)
      disposed = true
    },
  }
}
