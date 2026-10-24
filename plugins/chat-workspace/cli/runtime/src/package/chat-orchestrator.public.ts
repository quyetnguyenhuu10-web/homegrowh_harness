import type {
  ChatActivityBuffer,
  ChatContextUsageBuffer,
  ChatInput,
  ChatInputBuffer,
  ChatPageRequest,
  ChatRequestBuffer,
  MutableChatActivityBuffer,
  MutableChatContextUsageBuffer,
  MutableChatRenderBuffer,
  CancelRenderPayload,
} from "./ui-contract.js"
import {
  createHostChatActivityBuffer,
  createHostChatContextUsageBuffer,
} from "./host-ui-buffers.js"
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
import { normalize_error } from "../../../../../../package/error_contract/error.mjs"
import { hostError } from "../error.js"
import { WakeEventBuffer } from "./wake-event-buffer.js"
import { selectedModel, selectedAccess } from "./chat-input-selection.js"
import { userEvent } from "./user-message-event.js"
import type { HubChannel } from "./hub-channel.js"
import { createChatHubRouting } from "./chat-orchestrator.hub-routing.support_public.js"
import {
  isCancelEvent, isCancellation, activityFromEvent,
  contextUsageFromEvent, refreshesTranscript,
} from "./session-event-classification.js"

export type ChatOrchestrator = {
  handleInput(input: ChatInput): void
  handlePage(request: ChatPageRequest): void
  inputBuffer: ChatInputBuffer
  requestBuffer: ChatRequestBuffer
  activityBuffer: ChatActivityBuffer
  contextUsageBuffer: ChatContextUsageBuffer
  restoreLatest(): Promise<void>
  activateHub(): Promise<void>
  stopHubRouting(): void
}

function cancelStatusText(state: CancelRenderPayload): string {
  if (state.status === "running") return "Đang đóng phiên"
  if (state.status === "completed") return "Đóng thành công"
  return `Đóng thất bại: ${state.error.message}`
}

function queueHostFailure(
  report: (reason: unknown, operation: string) => Promise<void>,
  reason: unknown, operation: string, onFailure: (cause: unknown) => void,
): void {
  void report(reason, operation).catch(onFailure)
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
  hub?: { hub: HubChannel; conversationId: string; decodePayload?: (payload: Uint8Array) => unknown }
  /** Optional observer; desktop may forward semantic live deltas to its UI.
   * Does not modify database persistence or the Session V2 tool loop. */
  onSessionEvent?: (event: SessionEvent) => void
  includeToolCallId?: boolean
}

function persistableEvent(event: SessionEvent, failure: unknown): RuntimeEvent | null {
  const data = isJsonObject(event.data) ? event.data : null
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
  const sessionTool = event.source === "sessions_v2"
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

export function createChatOrchestrator(options: ChatOrchestratorOptions): ChatOrchestrator {
  const conversation = options.conversation.currentConversation()
  const emitBanner = (error: unknown) => {
    const normalized = normalize_error(error, { source: "host_cli", operation: "render_error" })
    options.renderBuffer.push({
      type: "error_banner",
      summary: normalized.message,
      raw: formatHostError(normalized),
      status: "error",
    })
  }
  const reportHostFailure = async (cause: unknown, operation: string, seen?: Set<string>) => {
    const signature = formatHostError(cause)
    if (seen?.has(signature)) return
    const error = normalize_error(cause, { source: "host_cli", operation })
    // Reporting must never depend on a second DB write completing. The
    // original failure is already known; surface it before durable storage.
    emitBanner(error)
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
      // The original Session failure remains the banner's primary error;
      // recording it failed independently. Preserve that secondary cause
      // rather than replacing the root error with a generic DB banner.
      emitBanner({
        ...error,
        causes: [...error.causes, normalize_error(databaseError, {
          source: "host_cli", operation: "persist_host_failure",
        })],
      } satisfies typeof error)
    }
  }
  const reportPageFailure = (error: unknown): void =>
    queueHostFailure(reportHostFailure, error, "page_request", () => {
      // A broken overlay must not reject the pagination queue.
    })
  const databaseCaller = createDatabaseChatCaller(
    options.database,
    { directory: conversation.db_path, file: conversation.db_file },
    options.renderBuffer,
    { includeToolCallId: options.includeToolCallId, onError: reportPageFailure },
  )
  const sessionConfig = options.sessionConfig ?? createSessionConfigApi()
  const executeSession = options.runSession ?? runSessionModel
  const activityBuffer: MutableChatActivityBuffer = createHostChatActivityBuffer()
  const elapsedClock = createElapsedClock(options.renderBuffer)
  const activeModel = options.models.find((model) => model.model_id === options.activeModelId)
  if (activeModel === undefined) throw hostError("initialize_orchestrator", "configuration_error", "Unknown active model", [{ modelId: options.activeModelId }])
  const contextUsageBuffer: MutableChatContextUsageBuffer = createHostChatContextUsageBuffer({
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
    let requestStartedAt: number | null = null
    for (;;) {
      const event = await buffer.next()
      if (event === null) return
      try { options.onSessionEvent?.(event) } catch (error) {
        options.onError?.(error)
      }
      const timestamp = Number(event.timestamp_ms)
      const streamId = event.references.find((reference) => reference.type === "stream_id")?.value
      const eventData = isJsonObject(event.data) ? event.data : null
      const failure = sessionEventFailure(event)
      // The model can spend many seconds reasoning before emitting its first
      // reasoning delta. Anchor Thinking to the native request_start, not the
      // first token, or a long request with a brief final burst shows 0s.
      if (event.source === "sessions_v2" && event.type === "request_start"
        && Number.isSafeInteger(timestamp)) requestStartedAt = timestamp
      // Compaction can precede the model request. Exclude that separately
      // displayed Summary phase from Thinking's clock.
      if (event.source === "provider" && event.type === "finished"
        && eventData?.phase === "summary" && Number.isSafeInteger(timestamp)
        && requestStartedAt !== null) requestStartedAt = timestamp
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
        const started = requestStartedAt !== null && requestStartedAt <= timestamp
          ? requestStartedAt : timestamp
        reasoningStarted.set(streamId, started)
        requestStartedAt = null
        activeReasoningStream = streamId
        const startedEvent: RuntimeEvent = {
          kind: "event",
          sequence: event.sequence,
          timestamp_ms: event.timestamp_ms,
          source: "provider",
          level: event.level,
          type: "reasoning_started",
          references: event.references,
          data: { phase: "request", started_at_ms: started },
        }
        const current = options.conversation.currentConversation()
        await options.database.appendEvent(current.db_path, current.db_file, startedEvent)
      }

      // Stop at the event marking the actual phase transition. Both tool
      // snapshots and summary/compaction may arrive before the late cumulative
      // reasoning_snapshot, which must not extend the elapsed time.
      const endsReasoning = event.source === "sessions_v2" && event.type === "tool_snapshot"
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
        const data = isJsonObject(durable.data) ? durable.data : {}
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
        if (failure !== null) {
          emitBanner(failure)
          throw {
            ...failure,
            causes: [...failure.causes, normalize_error(databaseError, {
              source: "host_cli", operation: "persist_session_event",
            })],
          } satisfies typeof failure
        }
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
      throw hostError("send", "validation_error", "Chat reasoning_effort is not allowed by selected model", [{ effort, model_id: model.model_id }])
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
    if (appended.row_position <= 0n) throw hostError("append_user", "protocol_error", "Database returned an invalid row_position", [{ row_position: String(appended.row_position) }])
    await databaseCaller.refreshLatest()

    // HH-DB-CANONICAL-20261011: raw events are persisted first. Only the
    // database plugin materializes canonical history; do not reconstruct it
    // from UI state or pass provider-specific wire input back to Session.
    const checkpoint = await options.database.materializeNormalizedHistory(
      current.db_path, current.db_file,
    )
    if (checkpoint.row_position !== appended.row_position) {
      throw hostError("materialize_history", "protocol_error", "Database normalized checkpoint does not match the latest appended user event")
    }
    const [history, sessionCurrent] = await Promise.all([
      options.database.readNormalizedHistory(current.db_path, current.db_file),
      options.database.getSessionCurrent(current.db_path, current.db_file),
    ])
    if (history === null) {
      throw hostError("read_normalized_history", "protocol_error", "Database returned no normalized history after materialization")
    }
    if (history.messages.length !== checkpoint.message_count) {
      throw hostError("read_normalized_history", "protocol_error", "Database normalized history count does not match its checkpoint", [{ history_count: history.messages.length, checkpoint_count: checkpoint.message_count }])
    }
    if (sessionCurrent === null) {
      throw hostError("get_session_current", "protocol_error", "Database returned no session_current after appending the user message")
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
      throw hostError("read_protocol_history", "protocol_error", "Database returned an invalid protocol history projection")
    }

    const buffer = new WakeEventBuffer() as WakeEventBuffer & SessionEventBuffer
    const sessionTask = executeSession(config, buffer, (control) => { activeControl = control })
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
        if (control === null) throw hostError("cancel", "state_error", "No active Session to cancel")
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

  const directInputBuffer: ChatInputBuffer = {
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

  const reportRoutingFailure = (error: unknown, operation: string): void => {
    queueHostFailure(reportHostFailure, error, operation, (failure) => {
      try { emitBanner(failure) } catch { /* renderer may already be closed */ }
    })
    try { options.onError?.(error) } catch { /* error already surfaced through banner */ }
  }
  const routing = options.hub === undefined ? null : createChatHubRouting({
    ...options.hub,
    onInput: (input) => directInputBuffer.push(input),
    onPage: (request) => databaseCaller.requestBuffer.push(request),
    onError: reportRoutingFailure,
  })

  return {
    // Direct entrypoints remain Host-owned. TUI sends via its own Hub client.
    handleInput: (input) => directInputBuffer.push(input),
    handlePage: (request) => databaseCaller.requestBuffer.push(request),
    inputBuffer: directInputBuffer,
    requestBuffer: databaseCaller.requestBuffer,
    activityBuffer,
    contextUsageBuffer,
    activateHub: () => routing?.activate() ?? Promise.resolve(),
    stopHubRouting: () => { routing?.stop() },
    restoreLatest: async () => {
      await databaseCaller.restoreLatest()
      elapsedClock.refresh()
    },
  }
}
