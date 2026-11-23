import { createHash } from "node:crypto"
import { join } from "node:path"
import { createToolEventDispatcher, type ToolRow } from "@hh/desktop-event-dispatcher"
import { createTokenDeltaParser } from "@hh/parse-token"
import { createTextTranscript, type TextRow } from "@hh/conversation-timeline"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { error, isRenderItem } from "@hh/desktop-protocol"
import type { ChatRenderItem } from "@hh/desktop-protocol/types"

type ObjectValue = Record<string, unknown>
type Profile = { vendor: string; endpoint: string }
type Identity = { conversationId: string; sendId: string }
type DisplayDeltaInput = {
  conversationId: string
  events: readonly unknown[]
  terminals: readonly unknown[]
  initial?: boolean
}
type DisplayTool = {
  id: string; run_id: string; turn_id: string; call_id: string;
  snapshot_position: string; name: string; arguments: Record<string, unknown>;
  result?: unknown; terminal_id?: string; command_id?: number; row?: unknown
}
type DisplayEvent = {
  row_position?: number | bigint; timestamp_ms?: number | bigint | string;
  sequence?: number | bigint | string; source?: unknown;
  type?: unknown; data?: unknown; references?: unknown
}
type DisplayTerminalChange = { terminal_id: string; command_id: number; revision: string }
type DisplayProjectionOwner = {
  displayPayloadTypes(document: unknown): string[]
  isDisplayTool(value: unknown): value is DisplayTool
  isDisplayEvent(value: unknown): value is DisplayEvent
  createDisplayProjection(owner: string, document: unknown, access: {
    tool(identity: {run_id?: string; turn_id?: string; call_id?: string;
      terminal_id?: string; command_id?: number}): Promise<DisplayTool | null>
    row(id: string): Promise<ChatRenderItem | null>
    terminal(terminalId: string, commandId: number): Promise<{
      ansiBase64: string; completed: boolean
    }>
  }): {
    event(event: DisplayEvent): Promise<void>
    terminal(change: DisplayTerminalChange): Promise<void>
    changes(): { rows: {id: string; row: ChatRenderItem}[]; tools: DisplayTool[] }
  }
}
type NativeEvent = {
  kind: string; sequence: number | string; timestamp_ms: number | string;
  source: string; level: number; type: string;
  references: { type: string; value: string }[]; data: unknown;
}
type SourceFrame = Identity & { event: NativeEvent }
type SendFinishedFrame = Identity & { kind: "send_finished"; status: "completed" | "failed"; error?: HHError; throughPosition?: string }
type NativeEofFrame = Identity & { kind: "native_eof"; sendStartedAtMs: number;
  sessionEndedAtMs: number; firstAiRowAtMs?: number }
type ToolRequestFrame = Identity & {
  kind: "tool_request"; requestId: string
  operation: "executor.tool_dispatch" | "executor.tool_finish"
  args: Record<string, unknown>
}
type InputIncludedFrame = Identity & { kind: "input_included"; inputId: string; turnId: string }
type TerminalBatch = {
  streamId: string; after: number; through: number;
  frames: { conversationId: string; terminalId: string; kind: "output" | "completed"; bytesBase64: string }[]
}
type Presented = { id: string; type: "reply" | "thinking"; content: string; streamId: string;
  lifecycle?: { status: "running" | "completed"; startedAtMs: number; finishedAtMs?: number };
  tokenStream?: { ownerId: string; frame: number } }

const object = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const fault = (operation: string, message: string, data: unknown[] = []) => ({
  source: "chat_workspace", operation, type: "protocol_error", message, data, causes: [],
})
const original = (cause: unknown, operation: string) => is_hh_error(cause) ? cause
  : normalize_error(cause, { source: "chat_workspace", operation })
const key = (conversationId: string, sendId: string) => JSON.stringify([conversationId, sendId])
const identity = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value))
    throw fault("presentation_identity", "Invalid " + field)
  if (field === "conversationId" && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value))
    throw fault("presentation_identity", "Invalid conversationId")
  return value
}
const count = (value: unknown, operation: string) => {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw fault(operation, "Expected a nonnegative Send event count")
  return value as number
}
const MAX_SSE_FRAME = 16 * 1024 * 1024
const MAX_FINISHED_IDENTITIES = 2048
const BARRIER_TIMEOUT_MS = 30_000
const durationId = (owner: string, sendId: string) =>
  `session-duration:${JSON.stringify([owner, sendId])}`
// Exact textRowId algorithm extracted from e07b446:
// backend/src/backend/transcript_identity.shared_leaf.ts. Independent
// Workspace cannot import Root implementation into its service binary.
function textRowId(owner: string, run: string, stream: string,
  channel: "content" | "reasoning"): string {
  return `text-${createHash("sha256").update(JSON.stringify([owner, run, stream, channel])).digest("hex")}`
}

/** Workspace is the only process running these two original presentation DSLs.
 * Root continues to own native Session, SQLite and SDK render-row RAM. */
export function createWorkspacePresentationOwner(options: {
  /** Chat-owned filesystem spool from the verified repository link; Root
   * remains the remote SQLite owner. */
  localJournalDirectory?: (conversationId: string) => string
  protocolRegistryPath?: string
  toolDocument: unknown
  tokenDocument: unknown
  display: DisplayProjectionOwner
  callRoot(op: string, args: ObjectValue): Promise<unknown>
  emit(event: string, payload: ObjectValue): void
  /** Root's terminal marker is delivered only after its ordered SSE cursor
   * has been committed; it is never projected as a native EventPort frame. */
  onSendFinished?: (input: SendFinishedFrame) => void
  ownsSend?: (conversationId: string, sendId: string) => boolean
  onToolRequest?: (input: ToolRequestFrame) => void
  onInputIncluded?: (input: InputIncludedFrame) => void
  onStreamFailure?: (cause: unknown) => void
  rootEvents?: (input: { after?: string; signal?: AbortSignal }) => Promise<ReadableStream<Uint8Array>>
  fileChanges?: {
    observe(input: Identity, event: NativeEvent): void
    finish(input: Identity): Promise<ChatRenderItem | null>
  }
}) {
  const tokenParser = createTokenDeltaParser(options.tokenDocument)
  const display = options.display
  const renderedIds = new Map<string, Set<string>>()
  // Only row identities are mirrored here so the original dispatcher can
  // detect its initial insert; actual SDK row contents remain in Root RAM.
  const readyPublishes = new Set<string>()
  const transcripts = new Map<string, {
    profile: Profile
    accumulator: ReturnType<typeof createTextTranscript>
    finished: boolean
  }>()
  const received = new Map<string, number>()
  const finishedIdentities = new Set<string>()
  const waiters = new Map<string, Set<() => void>>()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let abort: AbortController | undefined
  let readTask: Promise<void> | undefined
  let started = false
  let closed = false
  let streamFailure: unknown
  let closeTask: Promise<void> | undefined
  // Transport cursor is separate from EventPort.sequence and never enters a
  // tool event or the dispatcher. Advance it only AFTER the raw event is pushed.
  let transportEpoch: string | undefined
  let transportSequence = 0
  let lastTransportId: string | undefined

  const invokeRootDatabase = async (name: string, input: ObjectValue) => {
    try {
      const conversationId = identity(input.directory, "conversationId")
      if (input.file !== "conversation.db")
        throw fault("terminal_store", "Invalid conversation database identity")
      let value
      if (name === "append_terminal_delta") value = await options.callRoot("root.terminal.output", {
        conversationId, frame: {
          stream_id: input.stream_id, cursor: input.cursor, terminal_id: input.terminal_id,
          command_id: input.command_id, bytes_base64: input.bytes_base64, completed: input.completed,
        },
      })
      else if (name === "read_terminal_stream") value = await options.callRoot("root.terminal.history", {
        conversationId, terminal_id: input.terminal_id, command_id: input.command_id,
      })
      else throw fault("terminal_store", "Unsupported terminal storage operation")
      return { value, error: null }
    } catch (cause) { return { value: null, error: original(cause, "terminal_store") } }
  }
  const locateConversation = (conversationId: string) => ({
    directory: identity(conversationId, "conversationId"),
    file: "conversation.db",
  })
  const readRootDatabase = async (conversationId: string, name: string, input: ObjectValue) => {
    const result = await invokeRootDatabase(name, {
      ...locateConversation(conversationId), ...input,
    })
    if (result.error !== null) throw result.error
    return result.value
  }

  const render = (conversationId: string, sendId: string,
    row: ToolRow | Presented | Extract<ChatRenderItem, {type: "user" | "session_duration"}>,
    initial = false, timestampMs?: number) => {
    if (typeof row.id !== "string" || !row.id)
      throw fault("presentation_render", "Live row requires stable identity")
    const ids = renderedIds.get(conversationId) ?? new Set<string>()
    renderedIds.set(conversationId, ids)
    const first = initial && !ids.has(row.id)
    options.emit("presentation.render", { conversationId, sendId, row, initial: first,
      ...(timestampMs === undefined ? {} : { timestampMs }) })
    ids.add(row.id)
  }
  const dispatcher = createToolEventDispatcher({
    document: options.toolDocument,
    database: { invoke: invokeRootDatabase },
    locateConversation,
    ...(options.localJournalDirectory ? { journalDirectory: (id: string) =>
      options.localJournalDirectory!(identity(id, "conversationId")) } : {}),
    protocolRegistryPath: options.protocolRegistryPath,
    projectionOnly: !!options.rootEvents,
    ui: {
      bufferFor: conversationId => ({
        snapshot: () => [...(renderedIds.get(conversationId) ?? [])].map(id => ({ id })),
        update: (_id, row) => {
          const id = key(conversationId, row.id)
          if (readyPublishes.delete(id)) return
          render(conversationId, row.sendId ?? "", row)
        },
      }),
      onToolReady: (conversationId, row) => {
        render(conversationId, row.sendId ?? "", row, true)
        readyPublishes.add(key(conversationId, row.id))
      },
    },
    onError: cause => options.emit("workspace_error", cause),
  })

  const emitText = (conversationId: string, sendId: string,
    rows: readonly TextRow[], timestampMs?: number) => {
    for (const row of rows)
      render(conversationId, sendId, row, true, timestampMs)
  }
  const accept = (frame: unknown): SendFinishedFrame | ToolRequestFrame | InputIncludedFrame | NativeEofFrame | undefined => {
    if (object(frame) && frame.kind === "input_included") {
      if (typeof frame.inputId !== "string" || !frame.inputId || typeof frame.turnId !== "string" || !/^[1-9][0-9]*$/.test(frame.turnId))
        throw fault("presentation_stream", "Malformed native input inclusion")
      return { kind: frame.kind, conversationId: identity(frame.conversationId, "conversationId"),
        sendId: identity(frame.sendId, "sendId"), inputId: frame.inputId, turnId: frame.turnId }
    }
    if (object(frame) && frame.kind === "tool_request") {
      if (Object.keys(frame).sort().join(",") !== "args,conversationId,kind,operation,requestId,sendId"
        || typeof frame.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(frame.requestId)
        || !["executor.tool_dispatch", "executor.tool_finish"].includes(String(frame.operation))
        || !object(frame.args) || !object(frame.args.packet))
        throw fault("presentation_stream", "Malformed native tool request envelope")
      const conversationId = identity(frame.conversationId, "conversationId")
      const sendId = identity(frame.sendId, "sendId")
      if (frame.args.conversationId !== conversationId || frame.args.sendId !== sendId)
        throw fault("presentation_stream", "Native tool request identity mismatch")
      return frame as ToolRequestFrame
    }
    if (object(frame) && frame.kind === "send_finished") {
      if (Object.keys(frame).some(key => !["kind", "conversationId", "sendId", "status", "error", "throughPosition"].includes(key))
        || (frame.status !== "completed" && frame.status !== "failed")
        || (Object.hasOwn(frame, "error") && !is_hh_error(frame.error))
        || (Object.hasOwn(frame, "throughPosition") && (typeof frame.throughPosition !== "string"
          || !/^[1-9][0-9]*$/.test(frame.throughPosition))))
        throw fault("presentation_stream", "Malformed Send completion envelope")
      const conversationId = identity(frame.conversationId, "conversationId")
      const sendId = identity(frame.sendId, "sendId")
      return { kind: "send_finished", conversationId, sendId, status: frame.status,
        ...(is_hh_error(frame.error) ? { error: frame.error } : {}),
        ...(typeof frame.throughPosition === "string" ? { throughPosition: frame.throughPosition } : {}) }
    }
    if (object(frame) && frame.kind === "native_eof") {
      if (Object.keys(frame).some(field => !["kind", "conversationId", "sendId",
        "sendStartedAtMs", "sessionEndedAtMs", "firstAiRowAtMs"].includes(field))
        || typeof frame.sendStartedAtMs !== "number"
        || !Number.isSafeInteger(frame.sendStartedAtMs) || frame.sendStartedAtMs < 0
        || typeof frame.sessionEndedAtMs !== "number"
        || !Number.isSafeInteger(frame.sessionEndedAtMs)
        || frame.sessionEndedAtMs < frame.sendStartedAtMs
        || (frame.firstAiRowAtMs !== undefined && (typeof frame.firstAiRowAtMs !== "number"
          || !Number.isSafeInteger(frame.firstAiRowAtMs)
          || frame.firstAiRowAtMs < frame.sendStartedAtMs
          || frame.firstAiRowAtMs > frame.sessionEndedAtMs)))
        throw fault("presentation_stream", "Malformed native Session EOF duration envelope")
      const conversationId = identity(frame.conversationId, "conversationId")
      const sendId = identity(frame.sendId, "sendId")
      // An SSE reconnect can replay a prior Send's EOF. Exactly as with
      // native EventPort frames, a different Chat process must not ingest a
      // completion for a Send whose executor/presentation it does not own.
      if (options.ownsSend && !options.ownsSend(conversationId, sendId)) return undefined
      const transcript = transcripts.get(key(conversationId, sendId))
      if (!transcript) throw fault("presentation_stream", "Native EOF lacks its active Chat transcript")
      // EOF is ordered after the last EventPort frame and BEFORE SQLite seal.
      // Flush trailing token text before placing the single exact clock row.
      if (!transcript.finished) {
        emitText(conversationId, sendId,
          transcript.accumulator.finish(frame.sessionEndedAtMs), frame.sessionEndedAtMs)
        transcript.finished = true
      }
      render(conversationId, sendId, { id: durationId(conversationId, sendId),
        type: "session_duration", sendId, sendStartedAtMs: frame.sendStartedAtMs,
        sessionEndedAtMs: frame.sessionEndedAtMs,
        firstAiRowAtMs: frame.firstAiRowAtMs ?? frame.sendStartedAtMs }, true)
      return { kind: "native_eof", conversationId, sendId,
        sendStartedAtMs: frame.sendStartedAtMs, sessionEndedAtMs: frame.sessionEndedAtMs,
        ...(frame.firstAiRowAtMs === undefined ? {} : { firstAiRowAtMs: frame.firstAiRowAtMs }) }
    }
    if (!object(frame) || !object(frame.event))
      throw fault("presentation_stream", "Malformed Session event envelope")
    const conversationId = identity(frame.conversationId, "conversationId")
    const sendId = identity(frame.sendId, "sendId")
    if (options.ownsSend && !options.ownsSend(conversationId, sendId)) return undefined
    const event = frame.event
    if (typeof event.kind !== "string" || typeof event.source !== "string"
      || typeof event.type !== "string" || !Array.isArray(event.references)
      || (typeof event.timestamp_ms !== "number" && typeof event.timestamp_ms !== "string"))
      throw fault("presentation_stream", "Malformed original EventPort event")
    // Do not modify event/source/data/references. The native event is already
    // authored by its owner; dispatcher owns durable Send reference stamping.
    dispatcher.sessionBuffer(conversationId, sendId).push(event)
    options.fileChanges?.observe({ conversationId, sendId }, event as NativeEvent)
    if (event.source === "host_desktop" && event.type === "user_message"
      && object(event.data) && typeof event.data.content === "string"
      && event.data.user_message_failed !== true
      && typeof event.data.input_id === "string" && event.data.input_id) {
      const time = Number(event.timestamp_ms)
      const submitted = event.data.send_started_at_ms
      const at = typeof submitted === "number" && Number.isSafeInteger(submitted)
        && submitted >= 0 && submitted <= time ? submitted : time
      if (!Number.isSafeInteger(at) || at < 0)
        throw fault("presentation_stream", "Invalid native user message timestamp")
      const inputId = identity(event.data.input_id, "inputId")
      // Same ID as the original optimistic Send; never append a second bubble
      // at seal/history time. Interventions are owned by their existing Send.
      render(conversationId, sendId, { id: inputId, type: "user", inputId,
        content: event.data.content, timestampMs: at,
        ...(inputId === sendId ? {} : { sendId }),
        ...(Array.isArray(event.data.images) ? { images: event.data.images } : {}) }, true)
    }
    const transcript = transcripts.get(key(conversationId, sendId))
    if (transcript && event.source === "provider" && object(event.data)
      && event.data.phase === "request") {
      const streamId = event.references.find(ref => object(ref)
        && ref.type === "stream_id" && typeof ref.value === "string")?.value
      if (!streamId) throw fault("presentation_stream", "Provider text event lacks stream_id")
      const input = { conversationId, sendId, streamId,
        timestampMs: Number(event.timestamp_ms) }
      let rows: TextRow[] = []
      if (event.type === "data" && typeof event.data.raw === "string"
        && event.data.raw !== "[DONE]") {
        const sequence = event.data.delta_sequence
        if (!Number.isSafeInteger(sequence) || (sequence as number) < 0)
          throw fault("presentation_stream", "Provider fragment has no valid delta_sequence")
        if ((sequence as number) > (transcript.accumulator.lastSequence(input) ?? -1)) {
          const payload: unknown = JSON.parse(event.data.raw)
          const fragments = tokenParser.parse(transcript.profile.vendor, transcript.profile.endpoint, payload)
          rows = transcript.accumulator.delta({ ...input, sequence: sequence as number, fragments })
        }
      } else if (event.type === "content_snapshot" && typeof event.data.content === "string")
        rows = [transcript.accumulator.snapshot({ ...input, channel: "content",
          content: event.data.content })]
      else if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string")
        rows = [transcript.accumulator.snapshot({ ...input, channel: "reasoning",
          content: event.data.reasoning })]
      emitText(conversationId, sendId, rows, Number(event.timestamp_ms))
    }
    const id = key(conversationId, sendId)
    received.set(id, (received.get(id) ?? 0) + 1)
    for (const wake of waiters.get(id) ?? []) wake()
  }

  const wakeWaiters = () => {
    for (const group of waiters.values()) for (const wake of group) wake()
  }
  const failStream = (cause: unknown) => {
    if (closed || streamFailure !== undefined) return
    streamFailure = original(cause, "presentation_stream")
    started = false
    abort?.abort()
    wakeWaiters()
    options.onStreamFailure?.(streamFailure)
    options.emit("workspace_error", streamFailure as ObjectValue)
  }
  const readCursor = (id: string) => {
    const match = /^([0-9a-f]{32})\.([1-9][0-9]*)$/.exec(id)
    if (!match) throw fault("presentation_stream", "Missing or invalid transport event cursor")
    const sequence = Number(match[2])
    if (!Number.isSafeInteger(sequence))
      throw fault("presentation_stream", "Transport event cursor exceeds safe integer range")
    if (transportEpoch !== undefined && transportEpoch !== match[1])
      throw fault("presentation_stream", "Root Session event stream changed epoch")
    if (sequence > transportSequence + 1 && !(options.rootEvents && transportEpoch === undefined))
      throw fault("presentation_stream", "Root Session event stream has a missing frame")
    return { epoch: match[1], sequence }
  }
  const parseStream = async (source: ReadableStreamDefaultReader<Uint8Array>) => {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let tail = ""
    let data: string[] = []
    let dataBytes = 0
    let eventId: string | undefined
    const line = (value: string) => {
      const text = value.endsWith("\r") ? value.slice(0, -1) : value
      if (!text) {
        if (data.length) {
          const payload = data.join("\n")
          data = []
          dataBytes = 0
          if (!eventId) throw fault("presentation_stream", "Native SSE frame has no transport cursor")
          const cursor = readCursor(eventId)
          if (cursor.sequence > transportSequence) {
            const received = accept(JSON.parse(payload) as SourceFrame | SendFinishedFrame
              | ToolRequestFrame | InputIncludedFrame | NativeEofFrame)
            transportEpoch = cursor.epoch
            transportSequence = cursor.sequence
            lastTransportId = eventId
            if (received?.kind === "tool_request") {
              options.onToolRequest?.(received)
            } else if (received?.kind === "input_included") {
              options.onInputIncluded?.(received)
            } else if (received?.kind === "native_eof") {
              // The exact nonfinalized clock row has already been published.
              // This frame is not a terminal Send ACK: SQLite has not sealed.
            } else if (received) {
              const id = key(received.conversationId, received.sendId)
              if (!finishedIdentities.has(id)) {
                finishedIdentities.add(id)
                if (finishedIdentities.size > MAX_FINISHED_IDENTITIES)
                  finishedIdentities.delete(finishedIdentities.values().next().value!)
                options.onSendFinished?.(received)
              }
            }
          }
          eventId = undefined
        }
      } else if (text.startsWith("data:")) {
        const value = text.slice(5).trimStart()
        dataBytes += Buffer.byteLength(value, "utf8") + 1
        if (dataBytes > MAX_SSE_FRAME)
          throw fault("presentation_stream", "SSE frame exceeds 16 MiB")
        data.push(value)
      } else if (text.startsWith("id:")) {
        if (eventId !== undefined) throw fault("presentation_stream", "Repeated native SSE cursor")
        eventId = text.slice(3).trimStart()
      } else if (text.startsWith(":") || text.startsWith("event:")
        || text.startsWith("retry:")) {
        // Standard SSE transport metadata is not an EventPort event.
      } else throw fault("presentation_stream", "Unexpected SSE stream field")
    }
    while (!closed) {
      // A broken TCP/TLS body is an incomplete transport, not an EventPort
      // error. Resume from the last fully accepted frame on a new SSE GET.
      const chunk = await source.read().catch(() => null)
      if (!chunk) return
      if (chunk.done) {
        return
      }
      tail += decoder.decode(chunk.value, { stream: true })
      if (Buffer.byteLength(tail, "utf8") > MAX_SSE_FRAME)
        throw fault("presentation_stream", "SSE frame exceeds 16 MiB")
      for (;;) {
        const n = tail.indexOf("\n")
        if (n < 0) break
        const current = tail.slice(0, n)
        tail = tail.slice(n + 1)
        line(current)
      }
    }
  }
  const barrier = async (input: Identity & { through?: unknown }, operation: string) => {
    const conversationId = identity(input.conversationId, "conversationId")
    const sendId = identity(input.sendId, "sendId")
    const through = input.through === undefined ? received.get(key(conversationId, sendId)) ?? 0
      : count(input.through, operation)
    const id = key(conversationId, sendId)
    if (streamFailure !== undefined) throw streamFailure
    if (!started || closed) throw fault(operation, "Session event subscription is unavailable")
    if ((received.get(id) ?? 0) >= through) return
    await new Promise<void>((done, reject) => {
      let finished = false
      const pending = waiters.get(id) ?? new Set<() => void>()
      waiters.set(id, pending)
      const finish = (cause?: unknown) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        pending.delete(check)
        if (!pending.size) waiters.delete(id)
        if (cause === undefined) done()
        else reject(cause)
      }
      const check = () => {
        if (streamFailure !== undefined) return finish(streamFailure)
        if (closed) return finish(fault(operation,
          "Session event subscription closed before ordered events arrived",
          [{ conversationId, sendId, through, received: received.get(id) ?? 0 }]))
        if ((received.get(id) ?? 0) >= through) finish()
      }
      const timer = setTimeout(() => finish(fault(operation,
        "Timed out waiting for ordered Session events",
        [{ conversationId, sendId, through, received: received.get(id) ?? 0 }])), BARRIER_TIMEOUT_MS)
      pending.add(check)
      check()
    })
  }
  return {
    payloadTypes() {
      return display.displayPayloadTypes(options.toolDocument)
    },
    async displayDelta(input: DisplayDeltaInput) {
      const conversationId = identity(input.conversationId, "conversationId")
      if (!Array.isArray(input.events) || !Array.isArray(input.terminals)
        || (input.initial !== undefined && typeof input.initial !== "boolean"))
        throw fault("presentation_display_delta", "Invalid display delta envelope")
      const builder = display.createDisplayProjection(conversationId, options.toolDocument, {
        tool: async () => null,
        row: async () => null,
        terminal: async (terminalId, commandId) => {
          const result = await readRootDatabase(conversationId,
            "read_terminal_stream", { terminal_id: terminalId, command_id: commandId })
          if (!object(result) || typeof result.ansiBase64 !== "string"
            || typeof result.completed !== "boolean")
            throw error("history", "Database returned invalid terminal history")
          return { ansiBase64: result.ansiBase64, completed: result.completed }
        },
      })
      for (const raw of input.events) {
        if (!object(raw)) throw fault("presentation_display_delta", "Invalid incremental event")
        // The private JSONL bridge preserves uint64 BigInt values as exact
        // decimal strings. Restore only the database cursor's primitive type;
        // event source, data, references and Tool Status DSL stay unmodified.
        const event = typeof raw.row_position === "string"
          && /^[1-9][0-9]*$/.test(raw.row_position)
          ? { ...raw, row_position: BigInt(raw.row_position) } : raw
        if (!display.isDisplayEvent(event)
          || (typeof event.row_position !== "number" && typeof event.row_position !== "bigint")
          || BigInt(event.row_position) <= 0n
          || typeof event.source !== "string" || !event.source
          || typeof event.type !== "string" || !event.type
          || !Array.isArray(event.references)
          || !event.references.every(ref => object(ref) && typeof ref.type === "string"
            && typeof ref.value === "string"))
          throw fault("presentation_display_delta", "Invalid incremental event")
        await builder.event(event)
      }
      for (const raw of input.terminals) {
        if (!object(raw) || typeof raw.terminal_id !== "string" || !raw.terminal_id
          || raw.terminal_id.includes("\0")
          || typeof raw.command_id !== "number" || !Number.isSafeInteger(raw.command_id)
          || raw.command_id <= 0 || typeof raw.revision !== "string" || !raw.revision)
          throw fault("presentation_display_delta", "Invalid terminal cache mutation")
        await builder.terminal({
          terminal_id: raw.terminal_id,
          command_id: raw.command_id,
          revision: raw.revision,
        })
      }
      return builder.changes()
    },
    async start() {
      if (started || closed) throw fault("presentation_start", "Presentation stream already opened or closed")
      if (!options.rootEvents) throw fault("presentation_start", "Root event endpoint is missing")
      abort = new AbortController()
      reader = (await options.rootEvents({ after: lastTransportId, signal: abort.signal })).getReader()
      streamFailure = undefined
      started = true
      readTask = parseStream(reader).then(() => {
        if (!closed) throw fault("presentation_stream", "Root event stream ended")
      }).catch(failStream)
      return true
    },
    begin(input: Identity & { profile: Profile }) {
      const conversationId = identity(input.conversationId, "conversationId")
      const sendId = identity(input.sendId, "sendId")
      if (!started || closed || streamFailure !== undefined)
        throw streamFailure ?? fault("presentation_begin", "Session event stream is unavailable")
      if (!object(input.profile) || typeof input.profile.vendor !== "string"
        || typeof input.profile.endpoint !== "string")
        throw fault("presentation_begin", "Missing actual provider token profile")
      tokenParser.parse(input.profile.vendor, input.profile.endpoint, {})
      const id = key(conversationId, sendId)
      if (transcripts.has(id)) throw fault("presentation_begin", "Send transcript was already opened")
      transcripts.set(id, { profile: input.profile,
        accumulator: createTextTranscript({ rowId: item =>
          textRowId(item.conversationId, item.sendId, item.streamId, item.channel) }), finished: false })
      return true
    },
    async finish(input: Identity & { through: number }) {
      await barrier(input, "presentation_finish")
      const id = key(input.conversationId, input.sendId)
      const transcript = transcripts.get(id)
      if (!transcript) throw fault("presentation_finish", "Send transcript was never opened")
      if (!transcript.finished) {
        emitText(input.conversationId, input.sendId, transcript.accumulator.finish(Date.now()))
        transcript.finished = true
      }
      return transcript.accumulator.rows()
    },
    async fileChangesFinish(input: Identity & { through: number }) {
      await barrier(input, "file_changes_finish")
      return options.fileChanges?.finish({
        conversationId: identity(input.conversationId, "conversationId"),
        sendId: identity(input.sendId, "sendId"),
      }) ?? null
    },
    async checkpoint(input: Identity & { through: number; flush?: boolean }) {
      await barrier(input, "presentation_checkpoint")
      await dispatcher.checkpointSession(input.conversationId, input.sendId, { flush: input.flush })
      return true
    },
    async flush(input: Identity) {
      await dispatcher.flushSession(identity(input.conversationId, "conversationId"),
        identity(input.sendId, "sendId"))
      return true
    },
    async flushOwner(input: { conversationId: string }) {
      await dispatcher.flush(identity(input.conversationId, "conversationId"))
      return true
    },
    async recover(input: { conversationId: string }) {
      const conversationId = identity(input.conversationId, "conversationId")
      await dispatcher.recover(conversationId)
      return true
    },
    async restore(input: { conversationId: string }) {
      const conversationId = identity(input.conversationId, "conversationId")
      const rows = await dispatcher.restore(conversationId)
      for (const row of rows)
        if (!renderedIds.get(conversationId)?.has(row.id))
          render(conversationId, row.sendId ?? "", row, true)
      return rows
    },
    nativeCommands(input: Identity) {
      return dispatcher.nativeCommands(identity(input.conversationId, "conversationId"),
        identity(input.sendId, "sendId"))
    },
    ownsActiveTerminalRun(input: Identity & { toolCallId: string; terminalId: string }) {
      return dispatcher.ownsActiveTerminalRun(
        identity(input.conversationId, "conversationId"), identity(input.sendId, "sendId"),
        identity(input.toolCallId, "toolCallId"), identity(input.terminalId, "terminalId"))
    },
    async terminal(input: { conversationId: string; batch: TerminalBatch }) {
      const conversationId = identity(input.conversationId, "conversationId")
      const batch = input.batch
      if (!object(batch) || typeof batch.streamId !== "string" || !Array.isArray(batch.frames))
        throw fault("presentation_terminal", "Missing original terminal inbox batch")
      await dispatcher.dispatchTerminal(conversationId, {
        readBatch: async () => batch,
        // Physical Chat service ACKs its owned inbox only after this succeeds.
        ack: async () => {},
      })
      return true
    },
    async markFailedUserMessage(input: Identity & { inputId: string; through: number }) {
      count(input.through, "presentation_mark_failed_user_message")
      await barrier(input, "presentation_mark_failed_user_message")
      return dispatcher.sessionBuffer(identity(input.conversationId, "conversationId"),
        identity(input.sendId, "sendId"))
        .markFailedUserMessage(identity(input.inputId, "inputId"))
    },
    async close() {
      if (closeTask) return closeTask
      closed = true
      // Local shutdown is not an unexpected Root EOF. Wake every in-flight
      // Send barrier now; otherwise Root teardown can await a 30s timeout
      // even after the reader has been aborted successfully.
      wakeWaiters()
      abort?.abort()
      closeTask = (async () => {
        try { await readTask }
        finally {
          // Preserve the reader's original failure if the Workspace event
          // transport also failed, but never skip owned dispatcher cleanup.
          try { await dispatcher.dispose() }
          finally {
            transcripts.clear()
            renderedIds.clear()
            readyPublishes.clear()
            received.clear()
            finishedIdentities.clear()
            waiters.clear()
            reader = undefined
          }
        }
      })()
      return closeTask
    },
  }
}
