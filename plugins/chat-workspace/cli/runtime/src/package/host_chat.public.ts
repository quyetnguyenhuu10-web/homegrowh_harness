import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { dirname, resolve as resolvePath } from "node:path";
import { readArgs } from "../cli-args.js";
import { createAccessApi } from "../lib/access-api.js";
import { createConversationApi } from "../lib/conversation-api.js";
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock";
import { installedExecutable, installedRuntimeConfig } from "../lib/runtime-install.shared_leaf.js";
import { createCredentialApi } from "../lib/credential-api.js";
import { createConversationStore } from "@hh/conversation-store";
import { runDatabaseWorker } from "../lib/database-worker.js";
import { deserialize, serialize } from "node:v8";
import { isMainThread } from "node:worker_threads";
import type {
  DatabaseHistory, DatabaseProtocolHistory, DatabaseSessionCurrent, AppendUserResult,
} from "../lib/database-api.contract.js";
import { createModelApi } from "../lib/model-api.js";
import { sessionModel, sessionRuntime } from "@hh/session-runtime-v2";
import type { ChatActivityBuffer, ChatContextUsageBuffer, ChatInput, ChatInputBuffer, ChatPageRequest, ChatRequestBuffer, MutableChatActivityBuffer, MutableChatContextUsageBuffer, MutableChatRenderBuffer, CancelRenderPayload } from "./ui-contract.js";
import { createHostChatActivityBuffer, createHostChatContextUsageBuffer, createHostChatRenderBuffer } from "./host-ui-buffers.js";
import type { AccessOption } from "../lib/access-api.contract.js";
import type { ConversationApi } from "../lib/conversation-api.contract.js";
import type { DatabaseApi } from "../lib/database-api.contract.js";
import type { ModelApi, ModelOption } from "../lib/model-api.contract.js";
import { createSessionConfigApi } from "../lib/session-config-api.js";
import type { SessionConfigApi } from "../lib/session-config-api.contract.js";
import type { RuntimeEvent } from "../runtime.js";
import { isJsonObject } from "../lib/json-object.shared_leaf.js";
import type { UInt64, SessionEventReference, SessionEvent, SessionEventBuffer, SessionRunControl } from "./session-runner-local.contract.js";
import type { NetworkAccessLease } from "./session-access-lease.contract.js";
import type { ScheduleVendorDeadline, VendorIdleWatchdog } from "./vendor-idle-watchdog.contract.js";
import { acquireNetworkAccess as acquireHostNetworkAccess } from "./session-access-lease.js";
import { installSessionRunnerWorker } from "./session-runner-worker.js";
import { createElapsedClock } from "./elapsed-clock.js";
import { sessionEventFailure } from "./event-failure.js";
import { formatHostError } from "./format-error.js";
import { is_hh_error, normalize_error as normalizeHostError } from "@hh/error-contract";
import { hostError } from "../error.shared_leaf.js";
import { WakeEventBuffer } from "./wake-event-buffer.js";
import { selectedModel, selectedAccess } from "./chat-input-selection.js";
import { userEvent } from "./user-message-event.js";
import { HubChannel } from "@hh/message-hub/channel";
import { createTerminalBridge } from "./terminal-bridge.js";
import { createUiHubOutbound } from "./ui-hub-outbound.js";
import type { CommandStreamFrame } from "./terminal-tool-stream.contract.js";
import { createTerminalToolStream as createDefaultTerminalToolStream } from "./terminal-tool-stream.shared_leaf.js";
import { createChatHubRouting } from "./host_chat.hub-routing.support_public.js";
import { isCancelEvent, isCancellation, activityFromEvent, contextUsageFromEvent, refreshesTranscript } from "./session-event-classification.js";
import type { ChatRenderBufferMutation } from "./ui-contract.js";
import { renderEntries, firstRow, lastRow, renderItemFromDatabaseEvent as projectRenderItem, type RenderEntry } from "./database-render-projection.js";
import { currentRenderEntries, sameRenderItem, restoreMutations } from "./render-buffer-reconciliation.js";
import type { DatabaseChatCallerOptions } from "./database-chat-caller.contract.js";
import type { PreparedSessionConfig } from "../lib/session-config-api.contract.js";
import { SessionRunnerCorrelation } from "./worker-request-correlation.js";
import { createHubRunnerWorker } from "./session-runner.hub-transport.js";
import { decodeRunnerResponse } from "./session-runner-response.shared_leaf.js";
import type { WorkerRequest, WorkerResponse, RunnerWorker } from "./session-runner.contract.js";
export type { SessionEvent } from "./session-runner-local.contract.js";
export type { SessionEventBuffer } from "./session-runner-local.contract.js";
export type { SessionEventReference } from "./session-runner-local.contract.js";
export type { UInt64 } from "./session-runner-local.contract.js";
export type { SessionRunControl } from "./session-runner-local.contract.js";

/** The Public CLI owner reports bootstrap failures with the same canonical
 * six-field error normalization as its runtime failures. The process entry
 * owns stderr and exit status, but never interprets a thrown error itself. */
export function formatHostBootstrapFailure(cause: unknown): string {
  return formatHostError(normalizeHostError(cause, {
    source: "host_cli", operation: "boot",
  }))
}

/** Host's provider-completion projection is exclusively used by this
 * orchestrator. Its whitelist is read from the authoritative protocol files
 * and cached for the lifetime of this Host, never inferred from SSE deltas. */
const REGISTRY_PATH = resolvePath(import.meta.dir, "../../../../../../configs/model_protocol.json")
let completedEventTypes: ReadonlySet<string> | null = null

function readSnapshotProtocol(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isJsonObject(value)) throw hostError("read_snapshot_protocol", "configuration_error",
      "Snapshot protocol document must be a JSON object", [{ path }])
    return value
  } catch (error) {
    throw normalizeHostError(error, {
      source: "host_cli", operation: "read_snapshot_protocol", data: [{ path }],
    })
  }
}

function isNativeCompletedSnapshot(payload: Record<string, unknown>): boolean {
  if (completedEventTypes === null) {
    const registry = readSnapshotProtocol(REGISTRY_PATH)
    if (typeof registry.database_events !== "string") {
      throw hostError("read_snapshot_protocol", "configuration_error",
        "model_protocol.json has no database_events configuration", [{ path: REGISTRY_PATH }])
    }
    const sourcePath = resolvePath(dirname(REGISTRY_PATH), registry.database_events)
    const rules = readSnapshotProtocol(sourcePath)
    const native = rules.native_snapshots
    if (!isJsonObject(native) || !Array.isArray(native.completed_event_types)) {
      throw hostError("read_snapshot_protocol", "configuration_error",
        "database native_snapshots.completed_event_types must be a string array", [{ path: sourcePath }])
    }
    const types: string[] = []
    const values: unknown[] = native.completed_event_types
    for (const type of values) {
      if (typeof type !== "string" || type.length === 0) {
        throw hostError("read_snapshot_protocol", "configuration_error",
          "database native_snapshots.completed_event_types must be a string array",
          [{ path: sourcePath, value: type }])
      }
      types.push(type)
    }
    completedEventTypes = new Set(types)
  }
  return typeof payload.type === "string" && completedEventTypes.has(payload.type)
}

/** Public creates the native Hub once and hands its lifetime to the Host entry. */
export async function createHostMessageHub(runtimePath: string): Promise<HubChannel> {
  const settings: unknown = parse(await readFile(runtimePath, "utf8"))
  if (!isJsonObject(settings) || !isJsonObject(settings.runtime)
    || !isJsonObject(settings.runtime.session_runtime_executable)
    || typeof settings.runtime.session_runtime_executable.path !== "string") {
    throw hostError("read_runtime_config", "configuration_error", "Missing runtime.session_runtime_executable.path")
  }
  const executable = resolvePath(dirname(runtimePath), settings.runtime.session_runtime_executable.path)
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\hh-host-${randomUUID()}`
    : `/tmp/hh-host-${randomUUID()}.sock`
  return HubChannel.own(endpoint, executable)
}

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
    && (event.type === "tool_snapshot" || event.type === "tool_result"
      || event.type === "tool_batch_snapshot" || event.type === "tool_batch_result")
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
    const normalized = normalizeHostError(error, { source: "host_cli", operation: "render_error" })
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
    const error = normalizeHostError(cause, { source: "host_cli", operation })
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
        causes: [...error.causes, normalizeHostError(databaseError, {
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
  const sessionConfig = options.sessionConfig ?? createSessionConfigApi(sessionRuntime)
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
      const failure = sessionEventFailure(event, { isError: is_hh_error, normalizeError: normalizeHostError })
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
          : { status: "failed", error: normalizeHostError(failure, { source: "host_cli", operation: "cancel" }) }
        if (event.type === "cancel_started") activityBuffer.set(cancelStatusText(cancelActivity))
      }
      const startsSummary = event.source === "provider" && event.type === "started"
        && eventData?.phase === "summary"
      if (startsSummary
        && streamId !== undefined && Number.isSafeInteger(timestamp)) {
        const nativeStart = eventData?.started_at_ms
        summaryStarts.set(streamId, typeof nativeStart === "number" && Number.isSafeInteger(nativeStart)
          && nativeStart >= 0 && nativeStart <= timestamp ? nativeStart : timestamp)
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
      const endsReasoning = event.source === "sessions_v2"
        && (event.type === "tool_snapshot" || event.type === "tool_batch_snapshot")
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
        const nativeDuration = eventData.duration_ms
        if (typeof nativeDuration === "number" && Number.isSafeInteger(nativeDuration) && nativeDuration >= 0) {
          durable.data = { ...eventData, seconds: Math.floor(nativeDuration / 1000) }
        } else if (started !== undefined && Number.isSafeInteger(timestamp) && timestamp >= started) {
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
            causes: [...failure.causes, normalizeHostError(databaseError, {
              source: "host_cli", operation: "persist_session_event",
            })],
          } satisfies typeof failure
        }
        throw databaseError
      }
      if (failure !== null) {
        seen.add(formatHostError(failure))
        if (cancelActivity === null || event.type === "cancel_failed" || !isCancellation(failure, is_hh_error)) emitBanner(failure)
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
        const error = normalizeHostError(cause, { source: "host_cli", operation: "cancel" })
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
    normalizeError: normalizeHostError,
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

type HostTerminalToolStream = {
  onFrame(frame: CommandStreamFrame): void
  close(): Promise<void>
}

type HostTerminalToolStreamFactory = (options: {
  database: Pick<DatabaseApi, "saveTerminalResult">
  location(): { directory: string; file: string }
  renderBuffer: MutableChatRenderBuffer
  onError(error: unknown): void
}) => HostTerminalToolStream

/** Mutable ownership is passed from the process entry so partial bootstrap
 * can be cleaned up in the same order even if any stage fails. */
export type HostChatResources = {
  databaseApi?: Awaited<ReturnType<typeof createDatabaseApi>>
  terminalBridge?: ReturnType<typeof createTerminalBridge>
  terminalToolStream?: HostTerminalToolStream
  orchestrator?: ChatOrchestrator
  publisher?: ReturnType<typeof createUiHubOutbound>
}

/** CLI application policy belongs to the host orchestration boundary.
 * The native process entry retains terminal signals and exit/cleanup order. */
export async function prepareHostChatArguments(argv: string[]): Promise<ReturnType<typeof readArgs>> {
  const args = readArgs(argv)
  if (!args.credentials.length) return args
  const credentialApi = await createCredentialApi({ isError: is_hh_error, normalizeError: normalizeHostError })
  try {
    for (const credential of args.credentials) {
      const result = await credentialApi.set(credential.signature, credential.rawApiKey)
      if (result.type !== "success") throw result
    }
  } finally {
    for (const credential of args.credentials) credential.rawApiKey.fill(0)
    args.credentials.length = 0
  }
  return args
}

/** Compose Session, database, terminal and TUI publication at one Public owner.
 * No extra worker or transport is created; each created resource is transferred
 * immediately to the process entry for its existing deterministic cleanup.
 */
export async function initializeHostChatServices(
  options: {
    hub: HubChannel
    args: ReturnType<typeof readArgs>
    runtimePath: string
    createTerminalToolStream?: HostTerminalToolStreamFactory
  },
  resources: HostChatResources,
): Promise<{
  conversationId: string
  models: Awaited<ReturnType<Awaited<ReturnType<typeof createModelApi>>["listModels"]>>
  activeModelId: string
  accessOptions: Awaited<ReturnType<ReturnType<typeof createAccessApi>["listAccess"]>>
  activeAccessId: string | undefined
}> {
  // The packaged SDK must use the same application protocol registry that its
  // former repository-relative import resolved. Preserve explicit Host overrides.
  process.env.HH_DESKTOP_ROOT ??= resolvePath(import.meta.dirname, "../../../../../..")
  const { hub, args, runtimePath,
    createTerminalToolStream = (streamOptions: Parameters<HostTerminalToolStreamFactory>[0]) =>
      createDefaultTerminalToolStream(streamOptions, hostError),
  } = options
  const accessApi = createAccessApi(normalizeHostError)
  const defaultAccess = args.conversation === "new" ? await accessApi.defaultAccess() : undefined
  const [databaseApi] = await Promise.all([createDatabaseApi(hub, normalizeHostError,
    (endpoint, executable) => HubChannel.own(endpoint, executable)), prepareSessionRunner(hub)])
  resources.databaseApi = databaseApi
  const lockClient = createNativeFileLockClient({
    executable: installedExecutable(`homegrowth_harness${process.platform === "win32" ? ".exe" : ""}`),
    args: ["--", "file_lock"], source: "cli_file_lock",
  })
  const lockFile = (path: string) => lockClient.open(path)
  const conversationApi = await createConversationApi(
    args.workspace, args.conversation, lockFile, normalizeHostError, defaultAccess, databaseApi,
  )
  const conversationId = conversationApi.currentConversation().conversation_id
  const modelApi = await createModelApi(sessionModel)
  const [models, activeModel, accessOptions] = await Promise.all([
    modelApi.listModels(), modelApi.activeModel(), accessApi.listAccess(),
  ])
  if (!models.length) throw hostError("boot", "configuration_error", "No models are configured")

  const storedNetwork = conversationApi.currentConversation().repository?.network_access
  const activeAccessId = accessOptions.find(option => option.network_access === storedNetwork)?.id
    ?? accessOptions.find(option => option.network_access === "none")?.id
    ?? accessOptions[0]?.id

  // Host retains a comparison projection; the child still owns UI buffers.
  const renderBuffer = createHostChatRenderBuffer()
  resources.terminalToolStream = createTerminalToolStream({
    database: databaseApi,
    location: () => {
      const current = conversationApi.currentConversation()
      return { directory: current.db_path, file: current.db_file }
    },
    renderBuffer,
    onError: cause => renderBuffer.push({
      type: "error_banner", summary: "Terminal stream persistence failed",
      raw: formatHostError(cause), status: "error",
    }),
  })
  resources.terminalBridge = createTerminalBridge({
    isError: is_hh_error, normalizeError: normalizeHostError,
    connectHub: (endpoint, executable) => HubChannel.connect(endpoint, executable),
    ownerId: conversationId,
    workspace: args.workspace,
    runtimePath,
    conversationDbPath: conversationApi.currentConversation().db_path,
    networkAccess: () => conversationApi.currentConversation().repository?.network_access ?? "none",
    onCommandFrame: frame => resources.terminalToolStream?.onFrame(frame),
    onError: cause => renderBuffer.push({
      type: "error_banner", summary: "Terminal connection error",
      raw: formatHostError(cause), status: "error",
    }),
  })
  resources.orchestrator = createChatOrchestrator({
    workspace: args.workspace,
    conversation: conversationApi,
    database: databaseApi,
    modelApi,
    models,
    activeModelId: activeModel.model_id,
    accessOptions,
    renderBuffer,
    hub: { hub, conversationId },
  })
  await resources.orchestrator.activateHub()

  resources.publisher = createUiHubOutbound(hub, conversationId, cause => {
    // A broken transport cannot publish its own failure back into that channel.
    process.stderr.write(`TUI transport error: ${formatHostError(cause)}\n`)
  }, is_hh_error)
  await resources.publisher.activate()
  resources.publisher.publishRender(renderBuffer)
  resources.publisher.publishActivity(resources.orchestrator.activityBuffer)
  resources.publisher.publishContext(resources.orchestrator.contextUsageBuffer)

  return { conversationId, models, activeModelId: activeModel.model_id, accessOptions, activeAccessId }
}

type DatabaseLocation = {
  directory: string
  file: string
}

export type DatabaseChatCaller = {
  requestBuffer: ChatRequestBuffer
  restoreLatest(): Promise<void>
  refreshLatest(): Promise<void>
  refreshAfterAppend(rowPosition: bigint): Promise<void>
}

export type { DatabaseChatCallerOptions } from "./database-chat-caller.contract.js";
// The public database presentation owner also exposes the exact legacy projection.
// Its private decoder remains a single implementation in database-render-projection.
const projectionErrors = { isError: is_hh_error, normalizeError: normalizeHostError }
export function renderItemFromDatabaseEvent(
  event: Parameters<typeof projectRenderItem>[1],
  toolCalls?: Parameters<typeof projectRenderItem>[2],
  includeStreamId?: Parameters<typeof projectRenderItem>[3],
): ReturnType<typeof projectRenderItem> {
  return projectRenderItem(projectionErrors, event, toolCalls, includeStreamId)
}

export function createDatabaseChatCaller(
  database: DatabaseApi,
  location: DatabaseLocation,
  renderBuffer: MutableChatRenderBuffer,
  options: DatabaseChatCallerOptions = {},
): DatabaseChatCaller {
  const pageSize = options.pageSize ?? 120
  const maxPages = options.maxPages ?? 2
  const databaseReadLimit = options.databaseReadLimit ?? 120
  const maxItems = pageSize * maxPages
  if (!Number.isInteger(pageSize) || pageSize <= 0) throw hostError("create_database_chat_caller", "validation_error", "pageSize must be a positive integer", [{ pageSize }])
  if (!Number.isInteger(maxPages) || maxPages <= 0) throw hostError("create_database_chat_caller", "validation_error", "maxPages must be a positive integer", [{ maxPages }])
  if (!Number.isInteger(databaseReadLimit) || databaseReadLimit <= 0) {
    throw hostError("create_database_chat_caller", "validation_error", "databaseReadLimit must be a positive integer", [{ databaseReadLimit }])
  }

  let queue = Promise.resolve()

  // RAM is authoritative for rows already held by the render buffer. DB
  // provides completed ANSI snapshots only when loading a historical row.
  const hydrate = async (entries: RenderEntry[]): Promise<RenderEntry[]> => Promise.all(entries.map(async entry => {
    const item = entry.item
    if (item.type !== "tool" || (item.name !== "TerminalRun" && item.name !== "TerminalWrite")) return entry
    const terminalId = item.payload.result?.terminalId
    const commandId = item.payload.result?.commandId
    if (typeof terminalId !== "string" || !Number.isSafeInteger(commandId)
      || typeof commandId !== "number" || commandId <= 0) return entry
    const retained = renderBuffer.snapshot().find(previous =>
      previous.type === "tool"
      && (previous.name === "TerminalRun" || previous.name === "TerminalWrite")
      && previous.payload.result?.terminalId === terminalId
      && previous.payload.result?.commandId === commandId)
    if (retained?.type === "tool"
      && (retained.name === "TerminalRun" || retained.name === "TerminalWrite")
      && retained.payload.stream !== undefined) {
      return { ...entry, item: { ...item, payload: { ...item.payload, stream: retained.payload.stream } } }
    }
    // The native tool result is the state at command launch, so a persisted
    // "running" commandStatus can already have a finalized stream in DB on
    // a later restart. Never use that snapshot to skip historical hydration.
    if (!database.readTerminalStream) throw hostError("hydrate_terminal", "dependency_error", "Terminal DB API is unavailable")
    const stream = await database.readTerminalStream(location.directory, location.file, terminalId, commandId)
    return { ...entry, item: { ...item, payload: { ...item.payload, stream } } }
  }))

  const directionState = async (window: readonly RenderEntry[]) => {
    const first = window[0]?.row_position
    const last = window.at(-1)?.row_position
    if (first === undefined || last === undefined) {
      return { hasOlder: false, hasNewer: false }
    }
    const [older, newer] = await Promise.all([
      database.page(location.directory, location.file, first, 1),
      database.page(location.directory, location.file, undefined, 1, last),
    ])
    const lastItem = window.at(-1)?.item
    if (lastItem?.type === "tool" && lastItem.name === "cancel") {
      const projected = await fetchNewer(last)
      return {
        hasOlder: older.events.length > 0,
        hasNewer: projected.entries.length > 0 || projected.updates.some((update) => {
          const previous = window.find((entry) => entry.row_position === update.row_position)
          return previous !== undefined && !sameRenderItem(previous.item, update.item)
        }),
      }
    }
    return {
      hasOlder: older.events.length > 0,
      hasNewer: newer.events.length > 0,
    }
  }

  const fetchLatest = async (): Promise<{ entries: RenderEntry[]; hasOlder: boolean }> => {
    let before: bigint | undefined
    let rawEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true

    while ((projected.entries.length < pageSize || projected.unresolvedCallIds.size > 0) && more) {
      const page = await database.page(location.directory, location.file, before, databaseReadLimit)
      if (page.events.length === 0) {
        more = false
        break
      }
      rawEvents = [...page.events, ...rawEvents]
      projected = renderEntries(projectionErrors, rawEvents, options.includeToolCallId)
      const cursor = firstRow(page.events)
      more = page.has_older && cursor !== null
      before = cursor ?? undefined
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: await hydrate(overflow === 0 ? collected : collected.slice(overflow)),
      hasOlder: more || overflow > 0,
    }
  }

  const fetchOlder = async (before: bigint): Promise<{ entries: RenderEntry[]; hasOlder: boolean }> => {
    let cursor: bigint | undefined = before
    let rawEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true

    while ((projected.entries.length < pageSize || projected.unresolvedCallIds.size > 0) && more) {
      const page = await database.page(location.directory, location.file, cursor, databaseReadLimit)
      if (page.events.length === 0) {
        more = false
        break
      }
      rawEvents = [...page.events, ...rawEvents]
      projected = renderEntries(projectionErrors, rawEvents, options.includeToolCallId)
      const first = firstRow(page.events)
      more = page.has_older && first !== null
      cursor = first ?? undefined
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: await hydrate(overflow === 0 ? collected : collected.slice(overflow)),
      hasOlder: more || overflow > 0,
    }
  }

  const fetchNewer = async (after: bigint): Promise<{ entries: RenderEntry[]; updates: RenderEntry[]; hasNewer: boolean }> => {
    let cursor: bigint | undefined = after
    let forwardEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true
    let updates: RenderEntry[] = []

    while (projected.entries.length < pageSize && more) {
      const page = await database.page(location.directory, location.file, undefined, databaseReadLimit, cursor)
      if (page.events.length === 0) {
        more = false
        break
      }
      forwardEvents.push(...page.events)
      projected = renderEntries(projectionErrors, forwardEvents, options.includeToolCallId)
      const last = lastRow(page.events)
      more = page.has_newer && last !== null
      cursor = last ?? undefined
    }

    if (projected.unresolvedCallIds.size > 0 && forwardEvents.length > 0) {
      let contextBefore = firstRow(forwardEvents)
      let contextEvents: RuntimeEvent[] = []
      let hasContext = contextBefore !== null

      while (projected.unresolvedCallIds.size > 0 && hasContext && contextBefore !== null) {
        const page = await database.page(
          location.directory,
          location.file,
          contextBefore,
          databaseReadLimit,
        )
        if (page.events.length === 0) break
        contextEvents = [...page.events, ...contextEvents]
        const contextProjection = renderEntries(projectionErrors, [...contextEvents, ...forwardEvents], options.includeToolCallId)
        updates = contextProjection.entries.filter((entry) => entry.row_position <= after
          && entry.item.type === "tool" && entry.item.name === "cancel" && entry.item.payload.status !== "running")
        projected = {
          entries: contextProjection.entries.filter((entry) => entry.row_position > after),
          unresolvedCallIds: contextProjection.unresolvedCallIds,
        }
        contextBefore = firstRow(page.events)
        hasContext = page.has_older && contextBefore !== null
      }
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: await hydrate(overflow === 0 ? collected : collected.slice(0, pageSize)),
      updates: await hydrate(updates),
      hasNewer: more || overflow > 0,
    }
  }

  const restoreLatest = async () => {
    const restored = await fetchLatest()
    const current = currentRenderEntries(renderBuffer.snapshot())
    renderBuffer.batch(restoreMutations(current, restored.entries))
  }

  const loadPage = async (request: ChatPageRequest) => {
    const current = currentRenderEntries(renderBuffer.snapshot())
    if (request.direction === "older") {
      const before = current[0]?.row_position
      if (before === undefined) {
        renderBuffer.batch([], "older", {
          requestId: request.requestId,
          hasMore: false,
          hasOlder: false,
          hasNewer: false,
        })
        return
      }

      const loaded = await fetchOlder(before)
      const next = [...loaded.entries, ...current]
      const trimEnd = Math.max(0, next.length - maxItems)
      const window = trimEnd === 0 ? next : next.slice(0, next.length - trimEnd)
      const state = await directionState(window)

      renderBuffer.batch([
        { type: "prepend", items: loaded.entries.map((entry) => entry.item) },
        ...(trimEnd > 0 ? [{ type: "trim_end" as const, count: trimEnd }] : []),
      ], "older", {
        requestId: request.requestId,
        hasMore: state.hasOlder,
        hasOlder: state.hasOlder,
        hasNewer: state.hasNewer,
      })
      return
    }

    const after = current.at(-1)?.row_position
    if (after === undefined) {
      renderBuffer.batch([], "newer", {
        requestId: request.requestId,
        hasMore: false,
        hasOlder: false,
        hasNewer: false,
      })
      return
    }

    const loaded = await fetchNewer(after)
    const updates = loaded.updates.filter((entry) => current.some((previous) => previous.row_position === entry.row_position))
    const updated = current.map((entry) => updates.find((update) => update.row_position === entry.row_position) ?? entry)
    const next = [...updated, ...loaded.entries]
    const trimStart = Math.max(0, next.length - maxItems)
    const window = trimStart === 0 ? next : next.slice(trimStart)
    const state = await directionState(window)

    renderBuffer.batch([
      ...updates.flatMap((entry): ChatRenderBufferMutation[] => typeof entry.item.id === "string"
        ? [{ type: "update", id: entry.item.id, item: entry.item }] : []),
      { type: "append", items: loaded.entries.map((entry) => entry.item) },
      ...(trimStart > 0 ? [{ type: "trim_start" as const, count: trimStart }] : []),
    ], "newer", {
      requestId: request.requestId,
      hasMore: state.hasNewer,
      hasOlder: state.hasOlder,
      hasNewer: state.hasNewer,
    })
  }

  const requestBuffer: ChatRequestBuffer = {
    push(request) {
      queue = queue.then(() => loadPage(request)).catch((error) => {
        // The UI has already claimed this page request ID. Every failure must
        // send a matching receipt; otherwise its pending lock is permanent and
        // later scroll events at the physical edge can never request another
        // page. Keep the existing error reporting path as well.
        renderBuffer.batch([], request.direction, {
          requestId: request.requestId, hasMore: true, rejected: true,
        })
        try {
          options.onError?.(error)
        } catch {
          // Do not turn reporting failures into a rejected pagination queue.
        }
      })
    },
  }

  return {
    requestBuffer,
    restoreLatest: () => queue = queue.then(restoreLatest),
    refreshLatest: () => queue = queue.then(restoreLatest),
    refreshAfterAppend: (rowPosition) => queue = queue.then(async () => {
      const current = currentRenderEntries(renderBuffer.snapshot())
      const previous = await fetchOlder(rowPosition)
      const currentLast = current.at(-1)?.row_position
      const previousLast = previous.entries.at(-1)?.row_position
      const wasLatest = previousLast === undefined
        ? currentLast === undefined
        : currentLast === previousLast
      if (wasLatest) await restoreLatest()
      return undefined
    }),
  }
}

export type { WorkerRequest } from "./session-runner.contract.js";

export type { WorkerResponse } from "./session-runner.contract.js";

type PendingRun = {
  buffer: SessionEventBuffer
  resolve(): void
  reject(cause: unknown): void
  exposeControl?: (control: SessionRunControl) => void
}

export type { RunnerWorker } from "./session-runner.contract.js";

/** Single owner for the native Session Worker module and its launch options.
 * A missing env preserves the direct-runner behavior; the Hub transport
 * supplies its own isolated transport addresses when present. */
export function spawnSessionWorker(environment?: NodeJS.ProcessEnv): Worker {
  const env = {
    ...Object.fromEntries(Object.entries(environment ?? process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string")),
    HH_HOST_SESSION_WORKER: "1",
  }
  return new Worker(new URL(import.meta.url), { env })
}

function nativeRunnerWorker(): RunnerWorker {
  const worker = spawnSessionWorker()
  const adapter: RunnerWorker = {
    onmessage: null,
    onerror: null,
    postMessage(request) { worker.postMessage(request) },
    unref() {
      if (hasUnref(worker)) worker.unref()
    },
  }
  worker.onmessage = (event: MessageEvent<unknown>) => {
    try { adapter.onmessage?.(new MessageEvent("message", { data: decodeRunnerResponse(event.data) })) }
    catch (error) { adapter.onerror?.(new ErrorEvent("error", { error, message: "Invalid direct Session worker response" })) }
  }
  worker.onerror = event => adapter.onerror?.(event)
  return adapter
}

function hasUnref(value: unknown): value is { unref(): void } {
  return isJsonObject(value) && typeof value.unref === "function"
}

// Public owns one correlation registry for each transport/worker pair.
// The optional explicit transport is used by owner tests; the facade exposes
// only the original process-wide runner exports below.
export function createSessionRunnerTransport(worker: RunnerWorker) {
  const correlation = new SessionRunnerCorrelation<PendingRun>()
  worker.unref()

  worker.onmessage = (message: MessageEvent<WorkerResponse>) => {
    const response = message.data
    if (response.type === "ready") {
      if (response.ok) correlation.readySucceeded()
      else correlation.readyFailed(response.error)
      return
    }
    if (response.type === "cancel_result") {
      const cancellation = correlation.takeCancellation(response.requestId)
      if (response.ok) cancellation?.resolve()
      else cancellation?.reject(response.error)
      return
    }

    const run = correlation.findRun(response.id)
    if (run === undefined) return
    if (response.type === "control_ready") {
      run.exposeControl?.({ cancel: () => new Promise<void>((resolve, reject) => {
        const requestId = correlation.addCancellation({ resolve, reject })
        try {
          worker.postMessage({ type: "cancel", id: response.id, requestId } satisfies WorkerRequest)
        } catch (error) {
          correlation.takeCancellation(requestId)
          reject(error)
        }
      }) })
      return
    }

    if (response.type === "event") {
      run.buffer.push(response.event)
      return
    }

    correlation.takeRun(response.id)
    if (response.type === "done") run.resolve()
    else run.reject(response.error)
  }

  worker.onerror = (event) => {
    const error = normalizeHostError(event.error ?? event.message ?? "Session runner worker failed",
      { source: "host_session_worker", operation: "worker_error" })
    const { runs, cancellations } = correlation.failed(error)
    for (const run of runs) run.reject(error)
    for (const cancellation of cancellations) cancellation.reject(error)
  }

  async function prepareWorker(): Promise<void> {
    await correlation.ready
  }

  async function runWorker(
    config: PreparedSessionConfig,
    buffer: SessionEventBuffer,
    exposeControl?: (control: SessionRunControl) => void,
  ): Promise<void> {
    await correlation.ready
    return new Promise<void>((resolve, reject) => {
      const id = correlation.addRun({ buffer, resolve, reject, exposeControl })
      try {
        worker.postMessage({ type: "run", id, config } satisfies WorkerRequest)
      } catch (error) {
        correlation.takeRun(id)
        reject(error)
      }
    })
  }

  return { prepareSessionRunner: prepareWorker, runSessionModel: runWorker }
}

// The direct Worker remains available to owner tests and non-Hub clients,
// but production Hub startup must not create a second, unused Worker.
let productionTransport: ReturnType<typeof createSessionRunnerTransport> | null = null
let productionHub: Promise<void> | null = null
function transport(): ReturnType<typeof createSessionRunnerTransport> {
  productionTransport ??= createSessionRunnerTransport(
    nativeRunnerWorker(),
  )
  return productionTransport
}
export function prepareSessionRunner(hub?: HubChannel): Promise<void> {
  if (hub !== undefined && productionHub === null) {
    productionHub = (async () => {
      productionTransport = createSessionRunnerTransport(await createHubRunnerWorker(hub, spawnSessionWorker, normalizeHostError))
      await productionTransport.prepareSessionRunner()
    })()
  }
  return productionHub ?? transport().prepareSessionRunner()
}
export function runSessionModel(
  config: PreparedSessionConfig, buffer: SessionEventBuffer,
  exposeControl?: (control: SessionRunControl) => void,
): Promise<void> {
  return (productionHub ?? Promise.resolve()).then(() =>
    transport().runSessionModel(config, buffer, exposeControl))
}

type HostMessageHub = Awaited<ReturnType<typeof createHostMessageHub>>

function launchTui(hub: HostMessageHub, conversationId: string): {
  process: ChildProcess
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>
} {
  const entry = resolvePath(import.meta.dir, "../../../tui/src/chat_container/container.public.tsx")
  // The TUI owns the chat renderer and its UI buffers. The Host does not import
  // a UI module: the only bootstrap information is the Hub locator and ID.
  const child = spawn(process.execPath, ["--preload", "@opentui/solid/preload", entry], {
    cwd: resolvePath(import.meta.dir, "../.."),
    env: {
      ...process.env,
      HH_TUI_HUB_ENDPOINT: hub.endpoint,
      HH_TUI_HUB_EXECUTABLE: hub.executable,
      HH_TUI_CONVERSATION_ID: conversationId,
    },
    // Preserve the child's actual error outside the alternate screen.
    // An inherited stderr can be erased by OpenTUI before Host sees it.
    stdio: ["inherit", "inherit", "pipe"],
    windowsHide: false,
  })
  let stderr = ""
  child.stderr?.on("data", (data: Buffer) => {
    stderr = (stderr + data.toString("utf8")).slice(-65536)
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((done, reject) => {
    child.once("error", reject)
    // 'close' fires after the child's stderr pipe has drained. 'exit' alone
    // could lose the last and most informative failure lines.
    child.once("close", (code, signal) => done({ code, signal, stderr }))
  })
  return { process: child, exited }
}

async function boot(): Promise<void> {
  let requestShutdown!: () => void
  const shutdownRequested = new Promise<void>(complete => { requestShutdown = complete })
  // On Windows Ctrl+C reaches the Host and TUI. Keep Bun alive long enough
  // to shut down the conversation's Terminal Runtime before job_owner
  // closes the kill-on-close Job Object.
  const onShutdownSignal = (): void => { requestShutdown() }
  process.on("SIGINT", onShutdownSignal)
  process.on("SIGTERM", onShutdownSignal)
  try {
    await runHost(shutdownRequested)
  } finally {
    process.off("SIGINT", onShutdownSignal)
    process.off("SIGTERM", onShutdownSignal)
  }
}

async function runHost(shutdownRequested: Promise<void>): Promise<void> {
  const args = await prepareHostChatArguments(process.argv.slice(2))
  const runtimePath = installedRuntimeConfig()
  const hub = await createHostMessageHub(runtimePath)
  let tui: ReturnType<typeof launchTui> | undefined
  const resources: HostChatResources = {}
  const cleanup = async (): Promise<void> => {
    const { publisher, terminalBridge, orchestrator, terminalToolStream, databaseApi } = resources
    publisher?.stop()
    terminalBridge?.stop()
    orchestrator?.stopHubRouting()
    // Native daemon kills the conversation's PTYs and removes their logs.
    let terminalCleanupError: unknown
    try { await terminalBridge?.shutdown() }
    catch (error) { terminalCleanupError = error }
    await terminalToolStream?.close()
    if (tui && tui.process.exitCode === null) tui.process.kill()
    try { await databaseApi?.close?.() } finally { hub.close() }
    if (terminalCleanupError !== undefined) throw terminalCleanupError
  }
  try {
    // Public composes application capabilities and transfers ownership of
    // each created resource to the process entry for its established cleanup.
    const { conversationId, models, activeModelId, accessOptions, activeAccessId } =
      await initializeHostChatServices({ hub, args, runtimePath }, resources)
    const { publisher, terminalBridge, orchestrator } = resources
    if (!publisher || !terminalBridge || !orchestrator)
      throw hostError("boot", "dependency_error", "Host chat services are unavailable")

    tui = launchTui(hub, conversationId)
    await Promise.race([
      publisher.awaitUiReady(),
      shutdownRequested,
      tui.exited.then(exit => { throw hostError("boot_tui", "dependency_error",
        "TUI exited before registering its Message Hub addresses",
        [{ exit_code: exit.code, signal: exit.signal }],
        exit.stderr ? [hostError("tui_child", "dependency_error", "TUI startup diagnostic",
          [{ stderr: exit.stderr }], [], "tui")] : []) }),
    ])
    await publisher.publishInit({
      models,
      activeModelId,
      accessOptions,
      activeAccessId,
      placeholder: "Nhập message...",
    })

    await orchestrator.restoreLatest()
    terminalBridge.start()
    const exit = await Promise.race([
      tui.exited,
      shutdownRequested.then(() => ({ code: 0, signal: null, stderr: "" })),
    ])
    if (exit.code !== 0) throw hostError("tui_exit", "dependency_error",
      "TUI process exited unexpectedly",
      [{ exit_code: exit.code, signal: exit.signal }],
      exit.stderr ? [hostError("tui_child", "dependency_error", "TUI process diagnostic",
        [{ stderr: exit.stderr }], [], "tui")] : [])
  } finally { await cleanup() }
}



// The original native Session executor is part of this same Host+Worker
// Public owner; it is not reimplemented or proxied by another Session facade.
type HHError = ReturnType<typeof hostError>
export type { ScheduleVendorDeadline, VendorIdleWatchdog } from "./vendor-idle-watchdog.contract.js";
// A vendor deadline exists only during one local Session run. Keep its timer,
// correlation and cancellation with the Session operation that owns them.
export const vendorIdleTimeoutMs = 5 * 60 * 1000

/** Host policy: local Session/provider bookkeeping is not vendor traffic. */
export function createVendorIdleWatchdog(
  onTimeout: (error: HHError) => void,
  schedule: ScheduleVendorDeadline,
): VendorIdleWatchdog {
  let closed = false
  let generation = 0
  let vendorEvents = 0
  let lastVendorEvent: { sequence: string; timestamp_ms: string } | null = null
  let cancelDeadline = () => {}

  const arm = () => {
    const current = ++generation
    cancelDeadline()
    cancelDeadline = schedule(vendorIdleTimeoutMs, () => {
      if (closed || current !== generation) return
      closed = true
      generation++
      onTimeout({
        source: "host_cli", operation: "wait_vendor_event", type: "timeout",
        message: "Vendor emitted no event for 5 minutes",
        data: [{ timeout_ms: vendorIdleTimeoutMs, vendor_event_count: vendorEvents, last_vendor_event: lastVendorEvent }],
        causes: [],
      })
    })
  }
  arm()
  return {
    observe(event) {
      if (closed || event.source !== "provider" || event.type !== "data") return
      const data = event.data
      if (typeof data !== "object" || data === null || Array.isArray(data)
        || !("raw" in data) || typeof data.raw !== "string") return
      vendorEvents++
      lastVendorEvent = { sequence: String(event.sequence), timestamp_ms: String(event.timestamp_ms) }
      arm()
    },
    close() {
      if (closed) return
      closed = true
      generation++
      cancelDeadline()
    },
  }
}

type CommandResult = { command_id: UInt64; state: string; result: unknown }
type RequestStatus = {
  turn_id: UInt64
  model_finished: boolean
  tools_seen: UInt64
  tools_completed: UInt64
  next_tool: { tool_index: UInt64; tool_call: unknown; ready: boolean } | null
  context_usage: UInt64
  context_limit: UInt64
  checkpoint_exact: boolean
}

function runtimeProtocolError(operation: string, type: string, message: string): HHError {
  return { source: "cli_v2", operation, type, message, data: [], causes: [] }
}
function unwrapResult(result: Awaited<ReturnType<typeof sessionRuntime.invoke>>): unknown {
  if (result.error) throw result.error
  return result.value
}
function isUInt64(value: unknown): value is UInt64 {
  return typeof value === "bigint" && value >= 0n
    || typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}
function openedRuntime(value: unknown): { runtime_id: bigint; next_command_id: bigint } {
  if (!isJsonObject(value) || !isUInt64(value.runtime_id) || !isUInt64(value.next_command_id))
    throw runtimeProtocolError("open_persistent_runtime", "protocol_error", "Invalid runtime opening response")
  return { runtime_id: BigInt(value.runtime_id), next_command_id: BigInt(value.next_command_id) }
}
function commandResult(value: unknown): CommandResult {
  if (!isJsonObject(value) || !isUInt64(value.command_id) || typeof value.state !== "string")
    throw runtimeProtocolError("session_command", "protocol_error", "Invalid command result")
  return { command_id: value.command_id, state: value.state, result: value.result }
}
function sessionEvent(value: unknown): SessionEvent {
  if (!isJsonObject(value) || !isUInt64(value.sequence) || !isUInt64(value.timestamp_ms)
    || typeof value.source !== "string" || typeof value.level !== "number"
    || typeof value.type !== "string" || !Array.isArray(value.references))
    throw runtimeProtocolError("parse_event", "protocol_error", "Invalid parsed Session event")
  const references: unknown[] = value.references
  if (!references.every(entry => isJsonObject(entry)
    && typeof entry.type === "string" && typeof entry.value === "string"))
    throw runtimeProtocolError("parse_event", "protocol_error", "Invalid Session event references")
  return { ...value, sequence: value.sequence, timestamp_ms: value.timestamp_ms,
    source: value.source, level: value.level, type: value.type,
    references: references.filter((entry): entry is SessionEventReference =>
      isJsonObject(entry) && typeof entry.type === "string" && typeof entry.value === "string"),
    data: value.data,
    ...(value.error === undefined ? {} : { error: value.error }),
    ...(value.result === undefined ? {} : { result: value.result }),
    ...(typeof value.state === "string" ? { state: value.state } : {}) }
}
function requestStatus(value: unknown): RequestStatus {
  if (!isJsonObject(value) || !isUInt64(value.turn_id)
    || typeof value.model_finished !== "boolean" || !isUInt64(value.tools_seen)
    || !isUInt64(value.tools_completed) || !isUInt64(value.context_usage)
    || !isUInt64(value.context_limit) || typeof value.checkpoint_exact !== "boolean")
    throw runtimeProtocolError("request_status", "protocol_error", "Invalid request status")
  const next = value.next_tool
  if (next !== null && (!isJsonObject(next) || !isUInt64(next.tool_index)
    || typeof next.ready !== "boolean"))
    throw runtimeProtocolError("request_status", "protocol_error", "Invalid next tool status")
  const nextTool = next === null ? null : isJsonObject(next)
    && isUInt64(next.tool_index) && typeof next.ready === "boolean"
      ? { tool_index: next.tool_index, tool_call: next.tool_call, ready: next.ready }
      : null
  return { turn_id: value.turn_id, model_finished: value.model_finished,
    tools_seen: value.tools_seen, tools_completed: value.tools_completed,
    next_tool: nextTool, context_usage: value.context_usage,
    context_limit: value.context_limit, checkpoint_exact: value.checkpoint_exact }
}
function same(a: UInt64, b: UInt64): boolean { return BigInt(a) === BigInt(b) }
function controlEvent(event: SessionEvent): boolean {
  return event.source === "sessions_v2" &&
    (event.type === "tool_ready" || event.type === "request_finished"
      || event.type === "request_failed" || event.type === "failed"
      || event.type === "tool_result")
}
function isCancel(event: SessionEvent): boolean {
  return event.source === "sessions_v2" &&
    (event.type === "cancel_started" || event.type === "cancel_finished" || event.type === "cancel_failed")
}

/**
 * Pure Session V2: no V1 sandbox apply flag, workspace_access_ready preflight,
 * legacy runtime restart or V1 plugin fallback. Terminal ownership belongs
 * to the trusted conversation ID in the resident runtime.
 *
 * Session close and runtime shutdown are deliberately separate. The event
 * pump terminates at its own command_finished(close/cancel), NOT IPC EOF.
 */
async function runLeasedSession(
  config: PreparedSessionConfig,
  buffer: SessionEventBuffer,
  networkAccess: "none" | "internet_client",
  normalize_error: NormalizeError,
  scheduleVendorDeadline: ScheduleVendorDeadline,
  exposeControl?: (control: SessionRunControl) => void,
  reportFailure?: (cause: unknown) => void,
): Promise<void> {
  const session = sessionRuntime
  const owner = config.conversation.terminal_owner_id
  const runtimePath = config.runtime.runtime_path
  const opened = openedRuntime(unwrapResult(
    await session.invoke("open_persistent_runtime", {
      settings_path: runtimePath, terminal_owner_id: owner,
    }),
  ))
  const runtimeId = opened.runtime_id
  let commandId = opened.next_command_id
  let registered = false
  let sessionClosed = false
  let runFinished = false
  let pumpError: unknown = null
  let pump: Promise<void> | null = null
  let activityVersion = 0
  let wake: (() => void) | null = null
  let terminalCommandId: bigint | null = null
  let cancelId: bigint | null = null
  let cancelSubmission: Promise<void> | null = null
  let cancelDone: SessionEvent | null = null
  let cancelRequested = false
  let vendorWatchdog: VendorIdleWatchdog | undefined
  const vendorTimeout: { error: HHError | null } = { error: null }

  const signal = () => {
    activityVersion++
    const waiter = wake
    wake = null
    waiter?.()
  }
  const awaitActivity = async (version: number): Promise<void> => {
    if (activityVersion !== version) return
    await new Promise<void>((finish) => {
      if (activityVersion !== version) finish()
      else wake = finish
    })
  }
  const command = async (name: string, input: Record<string, unknown> = {}): Promise<CommandResult> => {
    if (cancelRequested && name !== "close")
      throw runtimeProtocolError(name, "cancelled", "Session command blocked during Cancel")
    const id = commandId++
    if (name === "close") terminalCommandId = id
    return commandResult(unwrapResult(await session.invoke(name, {
      runtime_id: runtimeId, command_id: id, ...input,
    })))
  }

  const consumeRuntimeEvents = async () => {
    try {
      for (;;) {
        const raw = unwrapResult(await session.invoke("stream_event", {
          runtime_id: runtimeId,
        }))
        if (raw === null) throw runtimeProtocolError("stream_event", "protocol_error",
          "Resident Session V2 runtime closed before the Session's terminal event")
        const event = sessionEvent(unwrapResult(await session.invoke("parse_event", { raw })))
        if (event.source === "session_runtime" && event.type === "ready") continue
        vendorWatchdog?.observe(event)
        buffer.push(event)
        if (isCancel(event) && cancelId !== null) {
          const data = isJsonObject(event.data) ? event.data : null
          if (isUInt64(data?.command_id) && same(data.command_id, cancelId)
              && event.type !== "cancel_started") {
            cancelDone = event
          }
        }
        if (controlEvent(event) || isCancel(event) ||
          event.source === "session_runtime" && event.type === "command_failed") signal()

        // The only safe end-of-Send boundaries. Runtime and its terminal
        // processes must remain alive for the next Send.
        if (event.source === "session_runtime" && event.type === "command_finished") {
          const data = isJsonObject(event.data) ? event.data : null
          if (isUInt64(data?.command_id) &&
              (terminalCommandId !== null && same(data.command_id, terminalCommandId)
              || cancelId !== null && same(data.command_id, cancelId)))
            return
        }
      }
    } catch (cause) {
      pumpError = cause
      signal()
    }
  }

  const control: SessionRunControl = {
    cancel() {
      if (cancelSubmission !== null) return cancelSubmission
      vendorWatchdog?.close()
      cancelRequested = true
      cancelId = commandId++
      cancelSubmission = (async () => {
        unwrapResult(await session.invoke("cancel_session", {
          runtime_id: runtimeId, command_id: cancelId,
        }))
        signal()
      })()
      return cancelSubmission
    },
  }
  const cancelled = async (): Promise<boolean> => {
    if (cancelSubmission === null) return false
    await cancelSubmission
    for (;;) {
      if (pumpError !== null) throw pumpError
      if (cancelDone !== null) break
      const version = activityVersion
      await awaitActivity(version)
    }
    if (cancelDone?.type === "cancel_failed") {
      const data = isJsonObject(cancelDone.data) ? cancelDone.data : null
      throw data?.error ?? runtimeProtocolError("cancel_session", "state_error", "Native cancellation failed")
    }
    sessionClosed = true
    registered = false
    return true
  }

  vendorWatchdog = createVendorIdleWatchdog((failure) => {
    vendorTimeout.error = failure
    // Use the same cooperative cancellation path as the user's Cancel.
    // Successful cleanup releases the resident lease and preserves terminals.
    void control.cancel().catch((cause: unknown) => {
      pumpError ??= cause
      signal()
    })
  }, scheduleVendorDeadline)
  let failed: unknown = null
  const cleanupFailures: HHError[] = []
  const rememberCleanup = (cause: unknown) => {
    if (failed === null) failed = cause
    else if (cause !== failed) cleanupFailures.push(normalize_error(cause, {
      source: "cli_v2", operation: "cleanup_session",
    }))
  }
  try {
    const { repo_json_path: _repoJsonPath, ...nativeConfig } = config
    await command("register_session", { config: {
      ...nativeConfig,
      runtime: { ...nativeConfig.runtime, network_access: networkAccess },
    } })
    registered = true
    pump = consumeRuntimeEvents()
    exposeControl?.(control)
    for (;;) {
      if (await cancelled()) break
      await command("declare_request")
      if (await cancelled()) break
      await command("start_request")
      let version = activityVersion
      let status = requestStatus((await command("request_status")).result)
      for (;;) {
        if (await cancelled()) break
        if (status.next_tool?.ready) {
          version = activityVersion
          status = requestStatus((await command("approve_tool", {
            turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
          })).result)
          continue
        }
        if (status.model_finished && same(status.tools_completed, status.tools_seen)) {
          const completed = await command("complete_request", { turn_id: status.turn_id })
          if (completed.state === "finished") {
            runFinished = true
            break
          }
          break
        }
        await awaitActivity(version)
        if (pumpError !== null) throw pumpError
        if (await cancelled()) break
        version = activityVersion
        status = requestStatus((await command("request_status")).result)
      }
      if (sessionClosed || runFinished) break
    }
  } catch (cause) {
    // Do not wait for runtime/IPC cleanup before reporting the primary
    // registration/request failure. Cleanup may itself block on a broken pipe.
    const normalized = normalize_error(cause, { source: "cli_v2", operation: "run_session" })
    if (!cancelRequested || normalized.type !== "cancelled") reportFailure?.(cause)
    try {
      if (!await cancelled()) failed = cause
    } catch (cancelError) {
      failed = {
        source: "cli_v2", operation: "cancel_after_failure", type: "dependency_error",
        message: "Cancellation check failed after the Session failure", data: [],
        causes: [
          normalize_error(cause, { source: "cli_v2", operation: "run_session" }),
          normalize_error(cancelError, { source: "cli_v2", operation: "cancel_session" }),
        ],
      } satisfies HHError
    }
  } finally {
    vendorWatchdog.close()
    if (registered && !sessionClosed) {
      try {
        await command("close")
        sessionClosed = true
      } catch (closeError) {
        rememberCleanup(closeError)
      }
    }
    if (pump !== null && sessionClosed) await pump
    if (pumpError !== null) rememberCleanup(pumpError)
    if (sessionClosed && failed === null) {
      try {
        unwrapResult(await session.invoke("release_persistent_runtime", { runtime_id: runtimeId }))
      } catch (releaseError) { rememberCleanup(releaseError) }
    }
    if (failed !== null || !sessionClosed) {
      // A broken Session/transport may not be reused. Terminate its owner
      // explicitly instead of releasing an inconsistent registry lease.
      try {
        unwrapResult(await session.invoke("close_runtime", { runtime_id: runtimeId }))
      } catch (closeError) { rememberCleanup(closeError) }
      if (pump !== null) await pump
    }
  }
  if (vendorTimeout.error !== null) {
    const causes: HHError[] = []
    if (failed !== null) causes.push(normalize_error(failed, { source: "host_cli", operation: "cancel_vendor_timeout" }))
    if (pumpError !== null && pumpError !== failed)
      causes.push(normalize_error(pumpError, { source: "host_cli", operation: "cancel_vendor_timeout" }))
    causes.push(...cleanupFailures)
    throw causes.length === 0 ? vendorTimeout.error : { ...vendorTimeout.error, causes } satisfies HHError
  }
  if (failed !== null) {
    if (cleanupFailures.length > 0) throw {
      source: "cli_v2", operation: "run_session", type: "dependency_error",
      message: "Session failed and cleanup reported additional errors",
      data: [], causes: [
        normalize_error(failed, { source: "cli_v2", operation: "run_session" }),
        ...cleanupFailures,
      ],
    } satisfies HHError
    throw failed
  }
}

export async function runSessionModelLocal(
  config: PreparedSessionConfig,
  buffer: SessionEventBuffer,
  exposeControl?: (control: SessionRunControl) => void,
  onFailure?: (cause: unknown) => void,
  errors?: { normalizeError: NormalizeError; scheduleVendorDeadline: ScheduleVendorDeadline;
    acquireNetworkAccess: (repoJsonPath: string, runtimePath: string, normalizeError: NormalizeError) => Promise<NetworkAccessLease> },
): Promise<void> {
  if (!errors) throw new TypeError("Session worker must provide its error and deadline capabilities")
  const normalize_error = errors.normalizeError
  const acquireNetworkAccess = errors.acquireNetworkAccess
  // Host has persisted the ChatInput selection into repo.json before Send.
  // Take the same native file lock as V1 and freeze the selected value for
  // this Session. The lock remains owned until Session close/cancel.
  let reported = false
  const report = (cause: unknown) => {
    if (reported) return
    reported = true
    onFailure?.(cause)
  }
  let lease: NetworkAccessLease
  try { lease = await acquireNetworkAccess(config.repo_json_path, config.runtime.runtime_path, normalize_error) }
  catch (cause) { report(cause); throw cause }
  let failed: unknown = null
  try { await runLeasedSession(config, buffer, lease.network_access,
    normalize_error, errors.scheduleVendorDeadline, exposeControl, report) }
  catch (cause) { failed = cause; report(cause) }
  try { await lease.close() }
  catch (cleanup) {
    if (failed === null) report(cleanup)
    const toError = (cause: unknown): HHError =>
      normalize_error(cause, { source: "cli_v2", operation: "release_access" })
    const primary: HHError[] = failed === null ? [] : [toError(failed)]
    throw {
      source: "cli_v2", operation: "release_access", type: "cleanup_error",
      message: "Cannot restore repo.json after Session", data: [{ path: config.repo_json_path }],
      causes: [...primary, toError(cleanup)],
    } satisfies HHError
  }
  if (failed !== null) throw failed
}

/** Host Public owns Database transport and the one self-contained Worker entry.
 * Native Message Hub and SQLite execute in an isolated Worker thread. */
type DatabaseWorkerMethod =
  | "append_event"
  | "save_terminal_result"
  | "read_terminal_stream"
  | "append_user"
  | "page"
  | "read_message_body"
  | "materialize_normalized_history"
  | "read_normalized_history"
  | "read_protocol_history"
  | "get_session_current"

type DatabaseWorkerRequest = {
  id: number
  method: DatabaseWorkerMethod
  args: unknown[]
}

type DatabaseWorkerResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: unknown }

type DatabaseWorkerMessage = DatabaseWorkerResponse
  | { type: "ready"; ok: true }
  | { type: "ready"; ok: false; error: unknown }

type PendingRequest = {
  resolve(value: unknown): void
  reject(cause: unknown): void
}

type NormalizeError = (cause: unknown, context: {
  source: string; operation: string; data?: unknown[]
}) => ReturnType<typeof hostError>
type DatabaseHubTransport = {
  readonly endpoint: string
  readonly executable: string
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
  receive(handle: string): Promise<{ kind: "data" | "receipt"; message_id: string;
    address: string; status: string; payload: Uint8Array }>
  close(): void
}

function databaseResultDecoders(normalize_error: NormalizeError) {
function invalidResult(operation: string): never {
  throw normalize_error(new Error(`Invalid database worker response for ${operation}`), {
    source: "host_database_worker", operation,
  })
}
function uint(value: unknown): value is bigint | number {
  return typeof value === "bigint" && value >= 0n
    || typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}
function eventValue(value: unknown): value is RuntimeEvent {
  if (!isJsonObject(value) || typeof value.kind !== "string"
    || !uint(value.sequence) || !uint(value.timestamp_ms)
    || typeof value.source !== "string" || typeof value.level !== "number"
    || typeof value.type !== "string" || !Array.isArray(value.references)) return false
  const references: unknown[] = value.references
  return references.every(item => isJsonObject(item)
    && typeof item.type === "string" && typeof item.value === "string")
}
function databaseHasUnref(value: unknown): value is { unref(): void } {
  return isJsonObject(value) && typeof value.unref === "function"
}
function rowResult(value: unknown): AppendUserResult {
  if (!isJsonObject(value) || !uint(value.row_position)) return invalidResult("append_event")
  return { row_position: BigInt(value.row_position) }
}
function historyResult(value: unknown): DatabaseHistory | null {
  if (value === null) return null
  if (!isJsonObject(value) || !Array.isArray(value.messages)) return invalidResult("read_history")
  const messages: unknown[] = value.messages
  if (!messages.every(isJsonObject)) return invalidResult("read_history")
  return { messages: messages.filter(isJsonObject) }
}
function protocolResult(value: unknown): DatabaseProtocolHistory {
  if (!isJsonObject(value)) return invalidResult("read_protocol_history")
  if (Array.isArray(value.messages)) return { messages: value.messages }
  if (Array.isArray(value.input)) return { input: value.input }
  return invalidResult("read_protocol_history")
}
function sessionCurrentResult(value: unknown): DatabaseSessionCurrent | null {
  if (value === null) return null
  if (!isJsonObject(value) || typeof value.model_id !== "string"
    || !Array.isArray(value.messages)
    || (value.provider !== undefined && typeof value.provider !== "string"))
    return invalidResult("get_session_current")
  const messages: unknown[] = value.messages
  if (!messages.every(isJsonObject)) return invalidResult("get_session_current")
  return { model_id: value.model_id, messages: messages.filter(isJsonObject),
    ...(typeof value.provider === "string" ? { provider: value.provider } : {}) }
}
return { invalidResult, uint, eventValue, databaseHasUnref, rowResult, historyResult,
  protocolResult, sessionCurrentResult }
}

export async function createDatabaseApi(sharedHub: DatabaseHubTransport | undefined,
  normalize_error: NormalizeError,
  ownHub: (endpoint: string, executable: string) => Promise<DatabaseHubTransport>): Promise<DatabaseApi> {
  const { invalidResult, uint, eventValue, databaseHasUnref, rowResult,
    historyResult, protocolResult, sessionCurrentResult } = databaseResultDecoders(normalize_error)
  const runtimePath = installedRuntimeConfig()
  const config: unknown = parse(await readFile(runtimePath, "utf8"))
  if (!isJsonObject(config) || !isJsonObject(config.runtime)
    || !isJsonObject(config.runtime.session_runtime_executable)
    || typeof config.runtime.session_runtime_executable.path !== "string")
    return invalidResult("runtime_configuration")
  const executable = resolvePath(dirname(runtimePath), config.runtime.session_runtime_executable.path)
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\hh-host-database-${randomUUID()}`
    : `/tmp/hh-host-database-${randomUUID()}.sock`
  const hub = sharedHub ?? await ownHub(endpoint, executable)
  const closeOwnedHub = async (): Promise<void> => {
    if (!sharedHub) hub.close()
  }
  const namespace = `host.database.${randomUUID()}`
  const requestsAddress = `${namespace}.requests`
  const responsesAddress = `${namespace}.responses`
  let responsesHandle: string
  try { responsesHandle = await hub.register(responsesAddress) }
  catch (error) { await closeOwnedHub(); throw error }
  // Bun Workers do not preserve URL search parameters in import.meta.url.
  // Explicit Worker environment is a bootstrap locator, never a data channel.
  let worker: Worker
  try {
    worker = new Worker(new URL(import.meta.url), { env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
        entry[1] !== undefined)),
      HH_HOST_DATABASE_WORKER: "1",
      HH_DB_HUB_ENDPOINT: hub.endpoint,
      HH_DB_HUB_EXECUTABLE: hub.executable,
      HH_DB_REQUESTS_ADDRESS: requestsAddress,
      HH_DB_RESPONSES_ADDRESS: responsesAddress,
    } })
  } catch (error) {
    await closeOwnedHub()
    throw error
  }
  const pending = new Map<number, PendingRequest>()
  let nextRequestId = 1
  let closing = false

  let resolveReady!: () => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<void>((done, reject) => {
    resolveReady = done
    rejectReady = reject
  })

  const consume = (packet: DatabaseWorkerMessage): void => {
    if ("type" in packet) {
      if (packet.ok) resolveReady()
      else rejectReady(packet.error)
      return
    }
    const response = packet
    const request = pending.get(response.id)
    if (request === undefined) return
    pending.delete(response.id)
    if (response.ok) request.resolve(response.value)
    else request.reject(response.error)
  }

  worker.onerror = (event) => {
    const error = normalize_error(event.error ?? event.message ?? "Database worker failed",
      { source: "host_database_worker", operation: "worker_error" })
    rejectReady(error)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }

  void (async () => {
    for (;;) {
      const message = await hub.receive(responsesHandle)
      if (message.kind === "receipt") {
        if (message.status === "accepted" || message.status === "delivered") continue
        throw normalize_error({ source: "message_hub", operation: "database_delivery",
          type: "dependency_error", message: "Database request delivery was not confirmed",
          data: [{ message_id: message.message_id, status: message.status }], causes: [] },
          { source: "host_database_worker", operation: "database_delivery" })
      }
      const decoded: unknown = deserialize(Buffer.from(message.payload))
      if (!isJsonObject(decoded)) return invalidResult("decode_database_response")
      if (decoded.type === "ready" && typeof decoded.ok === "boolean") {
        consume(decoded.ok ? { type: "ready", ok: true }
          : { type: "ready", ok: false, error: decoded.error })
      } else if (typeof decoded.id === "number" && typeof decoded.ok === "boolean") {
        consume(decoded.ok ? { id: decoded.id, ok: true, value: decoded.value }
          : { id: decoded.id, ok: false, error: decoded.error })
      } else invalidResult("decode_database_response")
    }
  })().catch(error => {
    if (closing) return
    const failure = normalize_error(error, { source: "host_database_worker", operation: "receive" })
    rejectReady(failure)
    for (const request of pending.values()) request.reject(failure)
    pending.clear()
  })

  try {
    await ready
  } catch (error) {
    closing = true
    worker.terminate()
    await closeOwnedHub()
    throw error
  }
  if (databaseHasUnref(worker)) worker.unref()

  const call = (method: DatabaseWorkerMethod, ...args: unknown[]): Promise<unknown> => {
    if (closing) return Promise.reject({ source: "host_database_worker", operation: method,
      type: "closed", message: "Database Worker has closed", data: [], causes: [] })
    const id = nextRequestId++
    return new Promise<unknown>((done, reject) => {
      pending.set(id, {
        resolve: done,
        reject,
      })
      const request: DatabaseWorkerRequest = { id, method, args }
      void hub.send(requestsAddress, serialize(request), responsesAddress).catch(error => {
        const pendingRequest = pending.get(id)
        pending.delete(id)
        pendingRequest?.reject(normalize_error(error, { source: "host_database_worker", operation: method }))
      })
    })
  }

  return {
    async close() {
      if (closing) return
      closing = true
      const error = { source: "host_database_worker", operation: "close", type: "closed",
        message: "Database Worker was closed", data: [], causes: [] }
      for (const request of pending.values()) request.reject(error)
      pending.clear()
      worker.terminate()
      await closeOwnedHub()
    },
    async appendEvent(directory, file, event) {
      const appended = rowResult(await call("append_event", directory, file, event))
      event.row_position = appended.row_position
      return appended
    },
    saveTerminalResult(directory, file, terminalId, commandId, bytesBase64) {
      return call("save_terminal_result", directory, file, terminalId, commandId, bytesBase64)
        .then(() => undefined)
    },
    readTerminalStream(directory, file, terminalId, commandId) {
      return call("read_terminal_stream", directory, file, terminalId, commandId).then(value => {
        if (!isJsonObject(value) || typeof value.ansiBase64 !== "string"
          || typeof value.completed !== "boolean") return invalidResult("read_terminal_stream")
        return { ansiBase64: value.ansiBase64, completed: value.completed }
      })
    },
    page(directory, file, before, limit = 120, after) {
      return call("page", directory, file, before, limit, after).then(value => {
        if (!isJsonObject(value) || !Array.isArray(value.events)
          || typeof value.has_older !== "boolean" || typeof value.has_newer !== "boolean")
          return invalidResult("page")
        const events: unknown[] = value.events
        if (!events.every(eventValue)) return invalidResult("page")
        return { events: events.filter(eventValue),
          has_older: value.has_older, has_newer: value.has_newer }
      })
    },
    async appendUser(directory, file, event) {
      const appended = rowResult(await call("append_user", directory, file, event))
      event.row_position = appended.row_position
      return appended
    },
    readMessageBody(directory, file) {
      return call("read_message_body", directory, file).then(historyResult)
    },
    materializeNormalizedHistory(directory, file) {
      return call("materialize_normalized_history", directory, file).then(value => {
        if (!isJsonObject(value) || !uint(value.row_position)
          || typeof value.message_count !== "number") return invalidResult("materialize_normalized_history")
        return { row_position: BigInt(value.row_position), message_count: value.message_count }
      })
    },
    readNormalizedHistory(directory, file) {
      return call("read_normalized_history", directory, file).then(historyResult)
    },
    readProtocolHistory(directory, file, endpointUrl, includeThinkingInHistory = true) {
      return call("read_protocol_history", directory, file, endpointUrl, includeThinkingInHistory)
        .then(protocolResult)
    },
    getSessionCurrent(directory, file) {
      return call("get_session_current", directory, file).then(sessionCurrentResult)
    },
  }
}

/** The owning Public module is now also the actual Bun executable entry.
 * Imports by Session/CLI tests do not start native workers or launch a TUI. */
if (!isMainThread && process.env.HH_HOST_DATABASE_WORKER === "1") {
  await runDatabaseWorker({
    connectHub: (endpoint, executable) => HubChannel.connect(endpoint, executable),
    createConversationStore, normalizeError: normalizeHostError,
  })
}

if (!isMainThread && process.env.HH_HOST_SESSION_WORKER === "1") {
  // The same Public owner starts one real isolated Session Worker. Native
  // access and file locks retain their original Worker-bound lifetimes.
  const lockClient = createNativeFileLockClient({
    executable: installedExecutable(`homegrowth_harness${process.platform === "win32" ? ".exe" : ""}`),
    args: ["--", "file_lock"], source: "cli_file_lock",
  })
  const lockPort = { open: (path: string) => lockClient.open(path), isContention: isFileLockContention }
  await installSessionRunnerWorker({
    connectHub: (endpoint, executable) => HubChannel.connect(endpoint, executable),
    normalizeError: normalizeHostError,
    runSessionModelLocal: (config, buffer, exposeControl, onFailure, errors) =>
      runSessionModelLocal(config, buffer, exposeControl, onFailure, {
        ...errors!, acquireNetworkAccess: (repoJsonPath, runtimePath, normalizeError) =>
          acquireHostNetworkAccess(repoJsonPath, runtimePath, normalizeError, lockPort),
      }),
  })
}

if (import.meta.main && isMainThread) {
  try {
    await boot()
  } catch (error) {
    process.stderr.write(`${formatHostBootstrapFailure(error)}\n`)
    process.exitCode = 1
  }
}
