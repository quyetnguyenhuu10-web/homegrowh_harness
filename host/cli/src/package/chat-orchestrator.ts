import type {
  ChatActivityBuffer,
  ChatContextUsageBuffer,
  ChatInput,
  ChatInputBuffer,
  ChatRequestBuffer,
  MutableChatActivityBuffer,
  MutableChatContextUsageBuffer,
  MutableChatRenderBuffer,
  CancelRenderPayload,
} from "../../../../plugins/tui/src/index.js"
import {
  createChatActivityBuffer,
  createChatContextUsageBuffer,
  cancelStatusText,
} from "../../../../plugins/tui/src/index.js"
import type { AccessOption } from "../lib/access-api.js"
import type { ConversationApi } from "../lib/conversation-api.js"
import type { DatabaseApi } from "../lib/database-api.js"
import type { ModelApi, ModelOption } from "../lib/model-api.js"
import {
  createSessionConfigApi,
  type SessionConfigApi,
} from "../lib/session-config-api.js"
import type { RuntimeEvent } from "../runtime.js"
import { isNativeCompletedSnapshot } from "../lib/provider-snapshot-protocol.js"
import { isJsonObject } from "../lib/json-object.js"
import { createDatabaseChatCaller } from "./database-chat-caller.js"
import {
  runSessionModel,
  type SessionEvent,
  type SessionEventBuffer,
  type SessionRunControl,
} from "./session-runner.js"
import { createElapsedClock } from "./elapsed-clock.js"
import { sessionEventFailure } from "./event-failure.js"
import { formatHostError } from "./format-error.js"
import { is_hh_error, normalize_error } from "@hh/plugin-loader"

export type ChatOrchestrator = {
  inputBuffer: ChatInputBuffer
  requestBuffer: ChatRequestBuffer
  activityBuffer: ChatActivityBuffer
  contextUsageBuffer: ChatContextUsageBuffer
  restoreLatest(): Promise<void>
}

export type ChatOrchestratorOptions = {
  workspace: string
  conversation: ConversationApi
  database: DatabaseApi
  modelApi: Pick<ModelApi, "setActiveModel">
  models: readonly ModelOption[]
  activeModelId: string
  accessOptions: readonly AccessOption[]
  renderBuffer: MutableChatRenderBuffer
  sessionConfig?: SessionConfigApi
  runSession?: typeof runSessionModel
  onError?: (error: unknown) => void
}

class WakeEventBuffer extends Array<SessionEvent> {
  private closed = false
  private wake: (() => void) | null = null

  override push(...events: SessionEvent[]): number {
    const length = super.push(...events)
    const current = this.wake
    this.wake = null
    current?.()
    return length
  }

  close(): void {
    this.closed = true
    const current = this.wake
    this.wake = null
    current?.()
  }

  async next(): Promise<SessionEvent | null> {
    for (;;) {
      const event = this.shift()
      if (event !== undefined) return event
      if (this.closed) return null
      await new Promise<void>((done) => {
        if (this.length > 0 || this.closed) {
          done()
          return
        }
        this.wake = done
      })
    }
  }
}

let lastUserSequence = 0n

function hostContractError(operation: string, type: string, message: string, data: unknown[] = []) {
  return { source: "host_cli", operation, type, message, data, causes: [] }
}

function selectedModel(models: readonly ModelOption[], input: ChatInput): ModelOption {
  const modelId = input.items.model_id
  if (typeof modelId !== "string" || modelId.length === 0) {
    throw hostContractError("select_model", "validation_error", "Chat input does not contain model_id")
  }
  const model = models.find((entry) => entry.model_id === modelId)
  if (model === undefined) throw hostContractError("select_model", "validation_error", `Unknown model_id from ChatContainer: ${modelId}`, [{ model_id: modelId }])
  return model
}

function selectedAccess(accessOptions: readonly AccessOption[], input: ChatInput): AccessOption {
  const accessId = input.items.access
  if (typeof accessId !== "string" || accessId.length === 0) {
    throw hostContractError("select_access", "validation_error", "Chat input does not contain access")
  }
  const access = accessOptions.find((entry) => entry.id === accessId)
  if (access === undefined) throw hostContractError("select_access", "validation_error", `Unknown access from ChatContainer: ${accessId}`, [{ access_id: accessId }])
  return access
}

function userEvent(input: ChatInput, model: ModelOption, conversationId: string): RuntimeEvent {
  const timestamp = BigInt(Date.now())
  const sequence = timestamp > lastUserSequence ? timestamp : lastUserSequence + 1n
  lastUserSequence = sequence
  return {
    kind: "event",
    sequence,
    timestamp_ms: timestamp,
    source: "host_cli",
    level: 2,
    type: "user_message",
    references: [{ type: "conversation_id", value: conversationId }],
    data: {
      content: input.text,
      provider: model.provider,
      model_id: model.model_id,
    },
  }
}

function persistableEvent(event: SessionEvent, failure: unknown | null): RuntimeEvent | null {
  const data = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
    ? event.data as Record<string, unknown>
    : null
  // HH-RAW-NORMALIZED-20261011: retain provider-completed Responses output
  // items unmodified for diagnostics. Never persist SSE deltas here. The
  // database plugin alone interprets this vendor payload as canonical rows.
  if (event.source === "provider" && event.type === "data"
    && data?.phase === "request"
    && typeof data.raw === "string") {
    let payload: unknown
    try { payload = JSON.parse(data.raw) } catch { payload = null }
    if (isJsonObject(payload)) {
      if (isNativeCompletedSnapshot(payload)) {
        return {
          kind: "event", sequence: event.sequence, timestamp_ms: event.timestamp_ms,
          source: "provider", level: event.level, type: "protocol_snapshot",
          references: event.references, data: payload,
        }
      }
    }
  }
  const providerSnapshot = event.source === "provider"
    && (
      event.type === "reasoning_snapshot"
      || event.type === "reasoning_started"
      || event.type === "reasoning_stopped"
      || event.type === "content_snapshot"
      || event.type === "summary_snapshot"
      || (event.type === "started" && data?.phase === "summary")
    )
  const completedSummary = event.source === "provider"
    && event.type === "finished"
    && data?.phase === "summary"
  // Preserve all structured EventPort errors (including secondary failures),
  // not only named Session error events. Never discard the six-field HHError.
  const sessionTool = event.source === "sessions"
    && (event.type === "tool_snapshot" || event.type === "tool_result")
  if (!providerSnapshot && !completedSummary && failure === null && !sessionTool && !isCancelEvent(event)) return null

  return {
    kind: "event",
    sequence: event.sequence,
    timestamp_ms: event.timestamp_ms,
    source: event.source,
    level: event.level,
    type: event.type,
    references: event.references,
    data: event.data,
    ...(failure === null ? {} : { error: failure }),
  }
}

function isCancelEvent(event: SessionEvent): boolean {
  return event.source === "sessions" && (event.type === "cancel_started"
    || event.type === "cancel_finished" || event.type === "cancel_failed")
}

function isCancellation(error: unknown): boolean {
  return is_hh_error(error) && (error.type === "cancelled" || error.causes.some(isCancellation))
}

function activityFromEvent(event: SessionEvent): string | null {
  if (event.source === "sessions" && event.type === "session_finished") return ""
  if (event.source === "sessions" && event.type === "failed") return ""
  if (event.source === "sessions" && (event.type === "tool_snapshot" || event.type === "tool_ready")) {
    return "Đang dùng công cụ"
  }

  if (event.source !== "provider" || event.type !== "data") return null
  const data = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
    ? event.data as Record<string, unknown>
    : null
  if (data?.phase !== "request") return null
  // Native Session already resolved the provider event using model_protocol
  // selectors and the tool stream DSL. Host consumes only its semantic result.
  if (data.response === "tool") return "Đang dùng công cụ"
  if (data.response === "content") return "Đang trả lời"
  if (data.response === "reasoning") return "Đang suy nghĩ"
  return null
}

function safeUsage(value: unknown): number | null {
  if (typeof value === "bigint") {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function contextUsageFromEvent(event: SessionEvent): number | null {
  const data = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
    ? event.data as Record<string, unknown>
    : null
  if (event.source === "sessions" && event.type === "context_usage") {
    return safeUsage(data?.used)
  }
  if (event.source === "session_runtime" && event.type === "command_finished"
    && data?.command === "declare_request") {
    const result = typeof data.result === "object" && data.result !== null
      && !Array.isArray(data.result) ? data.result as Record<string, unknown> : null
    return safeUsage(result?.context_usage)
  }
  return null
}

function refreshesTranscript(event: SessionEvent, failure: unknown | null): boolean {
  if (isCancelEvent(event)) return true
  if (failure !== null) return true
  if (event.source === "provider") {
    return event.type === "reasoning_snapshot"
      || event.type === "content_snapshot"
      || event.type === "summary_snapshot"
      || (event.type === "started"
        && typeof event.data === "object" && event.data !== null
        && !Array.isArray(event.data)
        && (event.data as Record<string, unknown>).phase === "summary")
  }
  return event.source === "sessions"
    && (event.type === "tool_snapshot" || event.type === "tool_result")
}

export function createChatOrchestrator(options: ChatOrchestratorOptions): ChatOrchestrator {
  const conversation = options.conversation.currentConversation()
  const emitBanner = (error: unknown) => {
    const record = typeof error === "object" && error !== null ? error as { message?: unknown } : null
    options.renderBuffer.push({
      type: "error_banner",
      summary: typeof record?.message === "string" ? record.message : String(error),
      raw: formatHostError(error),
      status: "error",
    })
  }
  const reportHostFailure = async (cause: unknown, operation: string, seen?: Set<string>) => {
    const signature = formatHostError(cause)
    if (seen?.has(signature)) return
    const error = normalize_error(cause, { source: "host_cli", operation })
    try {
      const current = options.conversation.currentConversation()
      const timestamp = BigInt(Date.now())
      const appended = await options.database.appendEvent(current.db_path, current.db_file, {
        kind: "event", sequence: timestamp, timestamp_ms: timestamp,
        source: "host_cli", level: 4, type: "host_failure", references: [],
        data: { operation, error }, error,
      })
      if (operation === "cancel") await databaseCaller.refreshAfterAppend(appended.row_position)
    } catch (databaseError) {
      // DB is unavailable: surface both errors without throwing into the renderer.
      emitBanner(databaseError)
    }
    emitBanner(error)
  }
  const databaseCaller = createDatabaseChatCaller(
    options.database,
    { directory: conversation.db_path, file: conversation.db_file },
    options.renderBuffer,
    { onError: (error) => {
      void reportHostFailure(error, "page_request").catch(() => {
        // A broken overlay must not reject the pagination queue.
      })
    } },
  )
  const sessionConfig = options.sessionConfig ?? createSessionConfigApi()
  const executeSession = options.runSession ?? runSessionModel
  const activityBuffer: MutableChatActivityBuffer = createChatActivityBuffer()
  const elapsedClock = createElapsedClock(options.renderBuffer)
  const activeModel = options.models.find((model) => model.model_id === options.activeModelId)
  if (activeModel === undefined) throw hostContractError("create_chat_orchestrator", "configuration_error", `Unknown active model: ${options.activeModelId}`, [{ model_id: options.activeModelId }])
  const contextUsageBuffer: MutableChatContextUsageBuffer = createChatContextUsageBuffer({
    used: null,
    limit: activeModel.context_limit,
  })
  let sendQueue = Promise.resolve()
  let activeControl: SessionRunControl | null = null
  let cancelActivity: CancelRenderPayload | null = null
  let cancelRequest: Promise<void> | null = null
  let cancelIssuedFor: SessionRunControl | null = null

  const consumeEvents = async (buffer: WakeEventBuffer, seen: Set<string>): Promise<void> => {
    const summaryStarts = new Map<string, number>()
    const reasoningStarted = new Map<string, number>()
    const reasoningStopped = new Map<string, number>()
    let activeReasoningStream: string | null = null
    for (;;) {
      const event = await buffer.next()
      if (event === null) return
      const timestamp = Number(event.timestamp_ms)
      const streamId = event.references.find((reference) => reference.type === "stream_id")?.value
      const eventData = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data)
        ? event.data as Record<string, unknown>
        : null
      const failure = sessionEventFailure(event)
      if (isCancelEvent(event)) {
        cancelActivity = event.type === "cancel_started" ? { status: "running" }
          : event.type === "cancel_finished" ? { status: "completed" }
          : { status: "failed", error: normalize_error(failure, { source: "host_cli", operation: "cancel" }) }
        if (event.type === "cancel_started") activityBuffer.set(cancelStatusText(cancelActivity))
      }
      const startsSummary = event.source === "provider" && event.type === "started"
        && eventData?.phase === "summary"
      if (startsSummary
        && streamId !== undefined && Number.isSafeInteger(timestamp)) {
        summaryStarts.set(streamId, timestamp)
      }
      const activity = activityFromEvent(event)
      if (activity !== null && cancelActivity === null) activityBuffer.set(activity)

      if (cancelActivity === null && activity === "Đang suy nghĩ" && streamId !== undefined
        && !reasoningStarted.has(streamId) && Number.isSafeInteger(timestamp)) {
        reasoningStarted.set(streamId, timestamp)
        activeReasoningStream = streamId
        const startedEvent: RuntimeEvent = {
          kind: "event",
          sequence: event.sequence,
          timestamp_ms: event.timestamp_ms,
          source: "provider",
          level: event.level,
          type: "reasoning_started",
          references: event.references,
          data: { phase: "request", started_at_ms: timestamp },
        }
        const current = options.conversation.currentConversation()
        await options.database.appendEvent(current.db_path, current.db_file, startedEvent)
      }

      // Stop at the event marking the actual phase transition. Both tool
      // snapshots and summary/compaction may arrive before the late cumulative
      // reasoning_snapshot, which must not extend the elapsed time.
      const endsReasoning = event.source === "sessions" && event.type === "tool_snapshot"
        || (event.source === "provider" && event.type === "data"
          && (activity === "Đang trả lời" || activity === "Đang dùng công cụ"))
        || event.source === "provider" && event.type === "reasoning_snapshot"
        || event.source === "provider" && event.type === "finished" && eventData?.phase === "request"
        || startsSummary
        || isCancelEvent(event) && event.type === "cancel_started"
      const stoppingStream: string | null = startsSummary
        ? activeReasoningStream
        : streamId !== undefined && reasoningStarted.has(streamId)
        ? streamId : activeReasoningStream
      if (endsReasoning && stoppingStream !== null
        && reasoningStarted.has(stoppingStream) && !reasoningStopped.has(stoppingStream)
        && Number.isSafeInteger(timestamp)) {
        const started = reasoningStarted.get(stoppingStream)!
        const stopped = Math.max(started, timestamp)
        reasoningStopped.set(stoppingStream, stopped)
        if (activeReasoningStream === stoppingStream) activeReasoningStream = null
        const current = options.conversation.currentConversation()
        const stoppedEvent: RuntimeEvent = {
          kind: "event", sequence: event.sequence, timestamp_ms: event.timestamp_ms,
          source: "provider", level: event.level, type: "reasoning_stopped",
          references: [{ type: "stream_id", value: stoppingStream }],
          data: { phase: "request", seconds: Math.max(0, Math.floor((stopped - started) / 1000)) },
        }
        await options.database.appendEvent(current.db_path, current.db_file, stoppedEvent)
      }

      const contextUsed = contextUsageFromEvent(event)
      if (contextUsed !== null) {
        contextUsageBuffer.set({
          used: contextUsed,
          limit: contextUsageBuffer.value().limit,
        })
      }

      const durable = persistableEvent(event, failure)
      if (durable === null) continue
      if (event.source === "provider" && event.type === "summary_snapshot"
        && eventData?.phase === "summary" && streamId !== undefined) {
        const started = summaryStarts.get(streamId)
        summaryStarts.delete(streamId)
        if (started !== undefined && Number.isSafeInteger(timestamp) && timestamp >= started) {
          durable.data = { ...eventData, seconds: Math.floor((timestamp - started) / 1000) }
        }
      }
      if (event.source === "provider" && event.type === "reasoning_snapshot"
        && streamId !== undefined && reasoningStarted.has(streamId)) {
        const data = durable.data as Record<string, unknown>
        const ended = reasoningStopped.get(streamId) ?? timestamp
        durable.data = {
          ...data,
          seconds: Math.max(0, Math.floor((ended - reasoningStarted.get(streamId)!) / 1000)),
        }
      }
      const current = options.conversation.currentConversation()
      let appended: { row_position: bigint }
      try {
        appended = await options.database.appendEvent(current.db_path, current.db_file, durable)
      } catch (databaseError) {
        if (failure !== null) emitBanner(failure)
        throw databaseError
      }
      if (failure !== null) {
        seen.add(formatHostError(failure))
        if (cancelActivity === null || event.type === "cancel_failed" || !isCancellation(failure)) emitBanner(failure)
      }
      if (refreshesTranscript(event, failure)) {
        await databaseCaller.refreshAfterAppend(appended.row_position)
      }
      // The terminal Cancel result now lives in the durable tool row, not the
      // transient activity line. Keep cancelActivity to suppress late provider phases.
      if (isCancelEvent(event) && event.type !== "cancel_started") activityBuffer.set("")
    }
  }

  const runInput = async (input: ChatInput): Promise<void> => {
    cancelActivity = null
    activityBuffer.set("Đang suy nghĩ")
    const reportedFailures = new Set<string>()
    try {
      await runInputBody(input, reportedFailures)
    } catch (error) {
      await reportHostFailure(error, "send", reportedFailures)
      options.onError?.(error)
    } finally {
      activityBuffer.set("")
      cancelActivity = null
    }
  }

  const runInputBody = async (input: ChatInput, reportedFailures: Set<string>): Promise<void> => {
    const model = selectedModel(options.models, input)
    const access = selectedAccess(options.accessOptions, input)
    const effort = input.items.reasoning_effort
    const supportedEfforts = model.reasoning_efforts ?? []
    if (supportedEfforts.length > 0
      ? typeof effort !== "string" || !supportedEfforts.includes(effort)
      : effort !== undefined && effort !== null) {
      throw hostContractError("run_input", "validation_error", "Chat reasoning_effort is not allowed by selected model")
    }

    // Persist the values selected in ChatContainer before any user-message
    // append, session-config construction or session execution.
    await options.modelApi.setActiveModel(model.model_id, typeof effort === "string" ? effort : null)
    const repository = options.conversation.currentConversation().repository
    if (repository?.access !== access.id
      || repository.filesystem_access !== access.filesystem_access
      || repository.network_access !== access.network_access) {
      await options.conversation.setAccess({
        id: access.id,
        filesystem_access: access.filesystem_access,
        network_access: access.network_access,
      })
    }

    // A fresh Send creates a new native Session with a new usage baseline.
    // The previous Session's checkpoint must not be displayed as this one's.
    // The first declare_request event supplies the precise pre-request usage
    // (checkpoint + session_current) used by C++ for compaction decisions.
    contextUsageBuffer.set({ used: null, limit: model.context_limit })
    const current = options.conversation.currentConversation()
    const event = userEvent(input, model, current.conversation_id)
    const appended = await options.database.appendUser(current.db_path, current.db_file, event)
    if (appended.row_position <= 0n) throw hostContractError("append_user", "protocol_error", "Database returned an invalid row_position")
    await databaseCaller.refreshLatest()

    // HH-DB-CANONICAL-20261011: raw events are persisted first. Only the
    // database plugin materializes canonical history; do not reconstruct it
    // from UI state or pass provider-specific wire input back to Session.
    const checkpoint = await options.database.materializeNormalizedHistory(
      current.db_path, current.db_file,
    )
    if (checkpoint.row_position !== appended.row_position) {
      throw hostContractError("materialize_normalized_history", "protocol_error", "Database normalized checkpoint does not match the latest appended user event")
    }
    const [history, sessionCurrent] = await Promise.all([
      options.database.readNormalizedHistory(current.db_path, current.db_file),
      options.database.getSessionCurrent(current.db_path, current.db_file),
    ])
    if (history === null) {
      throw hostContractError("read_normalized_history", "protocol_error", "Database returned no normalized history after materialization")
    }
    if (history.messages.length !== checkpoint.message_count) {
      throw hostContractError("read_normalized_history", "protocol_error", "Database normalized history count does not match its checkpoint")
    }
    if (sessionCurrent === null) {
      throw hostContractError("get_session_current", "protocol_error", "Database returned no session_current after appending the user message")
    }

    const config = await sessionConfig.build(
      options.workspace,
      current.conversation_id,
      model.model_id,
      history.messages,
      sessionCurrent,
      typeof effort === "string" ? effort : undefined,
    )

    // Check the same canonical checkpoint can be projected into this model's
    // configured protocol before starting a Session. The native tool loop
    // still extends canonical history and converts each later request itself;
    // passing provider-ready input here would cause double conversion.
    const projected = await options.database.readProtocolHistory(
      current.db_path, current.db_file, config.model.url,
      config.protocol.include_thinking_in_history ?? true,
    )
    const wire = "messages" in projected ? projected.messages
      : "input" in projected ? projected.input : null
    if (!Array.isArray(wire)) {
      throw hostContractError("read_protocol_history", "protocol_error", "Database returned an invalid protocol history projection")
    }

    const buffer = new WakeEventBuffer() as WakeEventBuffer & SessionEventBuffer
    const sessionTask = executeSession(config, buffer, true, (control) => { activeControl = control })
      .finally(() => {
        activeControl = null
        cancelIssuedFor = null
        buffer.close()
      })
    const eventTask = consumeEvents(buffer, reportedFailures)
    const [sessionResult, eventResult] = await Promise.allSettled([sessionTask, eventTask])
    if (eventResult.status === "rejected") throw eventResult.reason
    if (sessionResult.status === "rejected") throw sessionResult.reason
  }

  // Shared by the /cancel message emitted by ChatContainer and by a new Send
  // interrupting an active Session. The native Cancel API and its EventPort
  // statuses remain the single source of truth for both paths.
  const requestCancel = (): void => {
    if (cancelRequest !== null) return
    const control = activeControl
    if (control !== null) {
      if (cancelIssuedFor === control) return
      cancelIssuedFor = control
      cancelActivity = { status: "running" }
      activityBuffer.set(cancelStatusText(cancelActivity))
    }
    cancelRequest = (async () => {
      try {
        if (control === null) throw {
          source: "host_cli", operation: "cancel", type: "state_error",
          message: "No active Session to cancel", data: [], causes: [],
        }
        await control.cancel()
      } catch (cause) {
        if (control !== null && cancelIssuedFor === control) cancelIssuedFor = null
        const error = normalize_error(cause, { source: "host_cli", operation: "cancel" })
        await reportHostFailure(error, "cancel")
        // A submission failure also leaves no active Cancel status to display.
        if (cancelActivity?.status === "running") {
          cancelActivity = null
          activityBuffer.set("")
        }
        options.onError?.(error)
      }
    })().finally(() => { cancelRequest = null })
  }

  const inputBuffer: ChatInputBuffer = {
    push(input) {
      if (input.text.trim() === "/cancel") {
        requestCancel()
        return
      }
      if (activeControl !== null) requestCancel()
      if (activeControl === null) activityBuffer.set("Đang suy nghĩ")
      sendQueue = sendQueue.then(() => runInput(input)).catch((error) => {
        // Callback/render failures must not poison the next Send.
        activityBuffer.set("")
        try { emitBanner(error) } catch { /* renderer may already be closed */ }
      })
    },
  }

  return {
    inputBuffer,
    requestBuffer: databaseCaller.requestBuffer,
    activityBuffer,
    contextUsageBuffer,
    restoreLatest: async () => {
      await databaseCaller.restoreLatest()
      elapsedClock.refresh()
    },
  }
}
