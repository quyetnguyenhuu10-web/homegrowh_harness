import { join } from "node:path"
import type { ChatInput, ChatRenderItem, HostEvent,
  ExtensionDeployApproval, TerminalUnsandboxedApproval, FilesystemMode, WorkspaceAccessApproval, Access, ImageAttachment,
  ProtocolError as HHError } from "@hh/desktop-protocol/types"
import type { PluginRegistry, PluginHandle, SessionEvent, SessionSend,
  SessionOptions, SessionEventBuffer, SessionControl, SessionToolExecution } from "@hh/desktop-session/types"
import type { DesktopConfig } from "./config.contract.js";
import type { ConversationOwner } from "./host.owner.contract.js"
import { createTranscript, type TranscriptPorts } from "./transcript.js"
import type { PresentationTransport } from "./session_event_forwarder.shared_leaf.js"
import { userRowId, sessionDurationRowId } from "./transcript_identity.shared_leaf.js"
import { createSendOutcome } from "./send_outcome.js"
import type { createDisplayProjectionOwner } from "./display_projection.js"
import { sessionCurrentFromInput } from "./session_current_from_input.js"
import { sessionConfigEvent } from "./session_config.js"
import { contextUsageFromEvent } from "./context_usage.js"
import { previousContextCheckpoint } from "./previous_context.js"
import { ownedSessionEvent } from "./session_event_owner.js"
import type { createGeneratedImageProjector } from "./generated_image_output.js"
import { extensionControl } from "./extension_control.js"
import type { createInterventionQueue } from "@hh/chat-client/intervention"
import { recoverInterruptedRequestHistory } from "./history_recovery.js"
import { commitInterventionProof } from "./intervention_proof.js"
import { invoke } from "./capability.js"
import type { ActiveControl, WorkspaceApproval, ExtensionApproval } from "./host.types.js"

/** Host Public injects its actual dispatcher and identity operators; this
 * Send support module only sees operations it invokes, not the other owner. */
type DispatcherPort = {
  recover(owner: string): Promise<void>
  sessionBuffer(owner: string, sendId: string): {
    push(...events: unknown[]): number
    markFailedUserMessage(inputId: string): boolean
    observeSessionEvent(listener: (event: Record<string, unknown>) => void): void
  }
  checkpointSession(owner: string, sendId: string, options: { flush?: boolean }): Promise<void>
  flushSession(owner: string, sendId: string): Promise<void>
}
type SendPermissionSelection = {
  access: Access
  filesystemMode?: FilesystemMode
  hostLoopback?: boolean
  readOnlyFolders?: readonly string[]
}
type ChatPreparedModel = {
  staticConfig: NonNullable<SessionOptions["prepared_static_config"]>
  provider: string
  profile: { vendor: string; endpoint: string }
}
/** Send consumes only the rows it publishes and the handle operations it calls.
 * The SDK factory implementation and its full public types stay with Host Public. */
type ImageGenerationRow = Extract<ChatRenderItem, { type: "generated_image" }>
  & { id: string; status: "running" | "generating" | "completed" | "failed" }
type RetryRow = NonNullable<ReturnType<ReturnType<typeof createDisplayProjectionOwner>["retryRow"]>>
type ImageGenerationHandle = {
  readonly id: string
  update(status: "running" | "generating"): boolean
  finish(images: ImageGenerationRow["images"]): boolean
  fail(): boolean
}
type RetryHandle = {
  readonly id: string
  current(): RetryRow | undefined
  apply(row: RetryRow): boolean
  settle(status: "completed" | "failed", finishedAtMs: number): boolean
}
type SendDependencies<Fragment> = {
  display: Pick<ReturnType<typeof createDisplayProjectionOwner>,
    "cancelRow" | "pendingCancelRow" | "summaryRow" | "retryRow" | "retryAttemptFailureRow" | "retryWaitingRow" |
    "retryRowId" | "retryEventRowId" | "retryModelConfirmed">
  /** The Host Public owns the canonical Conversation Store projection and
   * injects exactly its real normalizer/projector, with typed fragments. */
  history: {
    normalize(event: SessionEvent, protocolPath: string): Fragment | null
    project(events: readonly SessionEvent[], fragments: readonly (Fragment | null)[],
      protocolPath: string): { messages: unknown[] }
  }
  durableSessionEvent(event: unknown): boolean
  toolRowId(owner: string, runId: string, turnId: string, callId: string): string
  /** A real Session factory is composed once by the Host Public owner. */
  createSessionApi(options: SessionOptions): {
    send(input: SessionSend, buffer: SessionEventBuffer,
      onControl?: (control: SessionControl) => void): Promise<void>
  }
  /** Host Public creates concrete SDK instances per Send, not this support owner. */
  createTranscriptPorts(document: unknown): TranscriptPorts
  /** Real Token DSL and transcript accumulation execute in the Chat Workspace
   * process. Root may retain the legacy injected transcript only in tests. */
  presentation?: PresentationTransport
  /** Public Host wires the actual headless SDK's canonical MCP serialization. */
  attachMcpReferences(text: string, mentions: ChatInput["mcpMentions"]): string
  protocol: {
    error(operation: string, message: string, data?: unknown[]): HHError
    object(value: unknown): value is Record<string, unknown>
    filesystemModes: readonly FilesystemMode[]
    /** The Host's canonical six-field error conversion and validation, not a
     * second implementation in the Send support layer. */
    normalizeError(cause: unknown, options: { source: string; operation: string; data?: unknown[] }): HHError
    isError(value: unknown): value is HHError
  }
  /** Public host owns SDK composition; Send owns the row lifecycle and publisher. */
  createImageGenerationHandle(owner: string, run: string, itemId: string,
    publish: (row: ImageGenerationRow, initial: boolean) => void): ImageGenerationHandle
  createRetryHandle(id: string, publish: (row: RetryRow, initial: boolean) => void): RetryHandle
  uploadImage(directory: string, source: AsyncIterable<Uint8Array>): Promise<ImageAttachment>
  config: DesktopConfig
  database: PluginHandle
  sessionPlugin: PluginHandle
  registryWithOwnership: PluginRegistry
  dispatcher: DispatcherPort
  choices: Access[]
  tokenDocument: unknown
  projectGeneratedImages: ReturnType<typeof createGeneratedImageProjector>
  interventionQueue: ReturnType<typeof createInterventionQueue>
  controls: Map<string, ActiveControl>
  workspaceApprovals: Map<string, WorkspaceApproval<WorkspaceAccessApproval>>
  extensionApprovals: Map<string, ExtensionApproval<ExtensionDeployApproval>>
  terminalApprovals: Map<string, ExtensionApproval<TerminalUnsandboxedApproval>>
  runtimes: Map<string, number | bigint>
  selectedNetworks: Map<string, "none" | "internet_client">
  usages: Map<string, { used: number; limit: number }>
  terminal?: { inbox: {
    readBatch(conversationId: string): Promise<{ streamId: string; after: number; through: number; frames: unknown[] }>
    ack(conversationId: string, cursor: number): Promise<void>
    subscribe?(listener: (conversationId: string) => void): () => void
  }; endpoint: string; address: string }
  /** Send only needs the transport route; management stays with the host. */
  closing(this: void): boolean
  emit(this: void, event: HostEvent): void
  locationFor(this: void, id: string): { directory: string; file: string }
  idsFor(this: void, owner: string): Set<string>
  persistFirstTitle(this: void, owner: ConversationOwner, title: string): Promise<void>
  /** Trusted reverse Send injected by the Root owner. Chat Workspace has
   * already prepared and retained the executor and native lease for this Send. */
  preparedToolExecution(this: void, owner: string, sendId: string): SessionToolExecution
  preparedModel(this: void, owner: string, sendId: string): ChatPreparedModel
  nextInterventionEventSequence(this: void): bigint
  render(this: void, owner: string, row: ChatRenderItem, initial?: boolean): Promise<void>
  markFirstAiRow(this: void, owner: string, sendId: string, rowId: string,
    rowType: "reply" | "thinking" | "tool" | "generated_image", timestampMs: number): boolean
  flushFirstAiRow(this: void, owner: string, sendId: string): void
  firstAiRowAtMs(this: void, owner: string, sendId: string): number | undefined
  report(this: void, cause: unknown, conversationId?: string): HHError
  finishWorkspaceApproval(this: void, requestId: string, allow: boolean): boolean
  finishExtensionApproval(this: void, requestId: string, allow: boolean): boolean
  finishTerminalApproval(this: void, requestId: string, allow: boolean): boolean
  rejectWorkspaceApprovals(this: void, conversationId?: string, sendId?: string): void
  rejectExtensionApprovals(this: void, conversationId?: string, sendId?: string): void
  rejectTerminalApprovals(this: void, conversationId?: string, sendId?: string): void
  publishPauseState(this: void, conversationId: string, sendId: string, state: "pausing" | "paused" | "resuming" | "running"): void
  maxRequestRetries(): number
  listConversations(sourceId: string, sourceSendId: string): Promise<unknown>
  sendMessage(sourceId: string, sourceSendId: string,
    message: { id: string; conversationId: string; text: string }): Promise<unknown>
  catalog(this: void): { id: string; repositoryPath: string; title: string }[]
}

/** Send-local projections and canonical context live here. The host retains the
 * active/native lifecycle, approvals, cancellation and shutdown authority. */
export function createHostSend<Fragment>(deps: SendDependencies<Fragment>) {
  const { cancelRow, pendingCancelRow, summaryRow, retryRow, retryAttemptFailureRow, retryWaitingRow,
    retryRowId, retryEventRowId, retryModelConfirmed } = deps.display
  const { durableSessionEvent, toolRowId, createSessionApi } = deps
  const { normalize: normalizeRuntimeEvent, project: projectHistoryFromCanonicalEvents } = deps.history
  const { attachMcpReferences, createTranscriptPorts, presentation } = deps
  const { error, filesystemModes, object, normalizeError: normalize_error, isError: is_hh_error } = deps.protocol
  const { createImageGenerationHandle, createRetryHandle, uploadImage,
    config, database, sessionPlugin, registryWithOwnership, dispatcher, choices,
    tokenDocument, projectGeneratedImages, interventionQueue,
    controls, workspaceApprovals, extensionApprovals, terminalApprovals, runtimes, selectedNetworks, usages,
    terminal, closing, emit, locationFor, idsFor, persistFirstTitle, preparedToolExecution, preparedModel,
    nextInterventionEventSequence,
    render, markFirstAiRow, flushFirstAiRow, firstAiRowAtMs, report, finishWorkspaceApproval, finishExtensionApproval, finishTerminalApproval,
    rejectWorkspaceApprovals, rejectExtensionApprovals, rejectTerminalApprovals, catalog, publishPauseState, maxRequestRetries, sendMessage, listConversations } = deps
  const historyRAM = new Map<string, { events: SessionEvent[]; normalized: (Fragment | null)[]; seen: Set<string> }>()
  const notifiedInterruptedHistory = new Set<string>()
  const cancelRows = new Map<string, Extract<ChatRenderItem, { type: "tool" }>>()
  // A row is visible at native EOF but remains unsealed until the complete
  // SQLite/terminal transaction commits. Retain only one pending duration
  // per Send so a retry can publish the exact same row with finalized=true.
  const pendingDurations = new Map<string, {
    owner: string; sendId: string; row: Extract<ChatRenderItem, { type: "session_duration" }>
  }>()
  const finalizingDurations = new Set<string>()
  // Even a Send with no display duration may still be committing its final
  // Session/terminal batch. Deletion must not race that SQLite writer.
  const pendingSeals = new Set<string>()
  const durationKey = (owner: string, sendId: string) => JSON.stringify([owner, sendId])
  // One clock per Send; native register_session allocates its loop_id.
  // The latest event with that loop_id is the clock endpoint, even when
  // session_finished was absent from the Session's final event batch.
  const loopClocks = new Map<string, { startedAtMs: number; loopId?: string; lastAtMs?: number }>()
  const publishLoopDurationAtHandoff = async (owner: string, sendId: string) => {
    const key = durationKey(owner, sendId)
    const clock = loopClocks.get(key)
    const old = pendingDurations.get(key)
    const ended = clock?.lastAtMs ?? old?.row.sessionEndedAtMs
    if (ended === undefined || !Number.isSafeInteger(ended) || ended < 0) return
    const started = Math.min(clock?.startedAtMs ?? old?.row.sendStartedAtMs ?? ended, ended)
    const observed = firstAiRowAtMs(owner, sendId)
    const first = observed !== undefined && observed <= ended ? observed
      : Math.min(old?.row.firstAiRowAtMs ?? started, ended)
    const row = { id: sessionDurationRowId(owner, sendId), type: "session_duration" as const,
      sendId, firstAiRowAtMs: first, sessionEndedAtMs: ended, sendStartedAtMs: started }
    pendingDurations.set(key, { owner, sendId, row })
    await render(owner, row, old === undefined)
  }
  const publishFinalized = async (owner: string, sendId: string): Promise<void> => {
    const id = durationKey(owner, sendId)
    const pending = pendingDurations.get(id)
    if (!pending || finalizingDurations.has(id)) return
    finalizingDurations.add(id)
    try {
      const state = await invoke(database, "read_send_state", { ...locationFor(owner), send_id: sendId })
      if (!object(state) || typeof state.sealed !== "boolean"
        || state.feedback !== null && state.feedback !== "like" && state.feedback !== "dislike")
        throw error("read_send_state", "Invalid persisted Send state")
      if (!state.sealed) return
      if (typeof state.through_position !== "string")
        throw error("read_send_state", "Persisted Send seal has no final row position")
      await render(owner, { ...pending.row, finalized: true, rating: state.feedback } as ChatRenderItem)
      pendingDurations.delete(id)
      emit({ type: "send_persisted", conversationId: owner, sendId,
        throughPosition: state.through_position })
    } finally { finalizingDurations.delete(id) }
  }
  const refreshFinalized = (owner: string) => {
    for (const pending of pendingDurations.values())
      if (pending.owner === owner)
        void publishFinalized(owner, pending.sendId).catch(cause => { report(cause, owner) })
  }
  const cancelledInPreflight = Symbol("cancelled-before-native-session")
  const runSend = async (owner: ConversationOwner, input: ChatInput, control: ActiveControl) => {
    control.trace?.("preflight_started")
    // Chat alone observes original native tool events and owns Undo manifest.
    // Renderer RAM writes never block the native event reader. Their failures
    // are nevertheless part of the Send outcome: wait only at terminal EOF,
    // then refuse a false "completed" if the answer could not reach UI RAM.
    const presentationWrites = new Set<Promise<void>>()
    let presentationFailure: unknown
    const present = (write: Promise<void>) => {
      if (presentationWrites.has(write)) return
      presentationWrites.add(write)
      void write.catch(cause => { presentationFailure ??= cause }).finally(() => {
        presentationWrites.delete(write)
      })
    }
    // A remote model/DB/config operation may be stuck before the native Session
    // exists (for instance when a remote provider has not connected). Stop must
    // not wait for that unrelated operation to finish before it can close Send.
    const cancelled = new Promise<typeof cancelledInPreflight>(resolve => {
      control.cancelBeforeNative.signal.addEventListener("abort",
        () => resolve(cancelledInPreflight), { once: true })
    })
    const preflight = async <T>(work: Promise<T>): Promise<T> => {
      if (control.cancelBeforeNative.signal.aborted) throw cancelledInPreflight
      const result = await Promise.race([work.then(value => ({ value })), cancelled])
      if (result === cancelledInPreflight || control.cancelBeforeNative.signal.aborted)
        throw cancelledInPreflight
      return result.value
    }
    let historical = historyRAM.get(owner.id)
    if (!historical) {
      // Restarted Desktop must replay every crash-safe EOF receipt before
      // constructing the next model history from SQLite.
      await preflight(dispatcher.recover(owner.id))
      // One cold DB read per conversation lifetime. Later Sends replay from
      // RAM even while prior Session batches are awaiting SQLite/migration.
      const saved = await preflight(invoke(database, "read_canonical_events", locationFor(owner.id)))
      if (!object(saved) || !Array.isArray(saved.events)
        || !Array.isArray(saved.fragments) || saved.events.length !== saved.fragments.length)
        throw error("send", "Invalid stored normalized event history")
      historical = { events: saved.events as SessionEvent[],
        normalized: saved.fragments as (Fragment | null)[], seen: new Set<string>() }
      historyRAM.set(owner.id, historical)
    }
    const recovered = recoverInterruptedRequestHistory(historical.events,
      historical.normalized, config.protocolPath, {
        project: projectHistoryFromCanonicalEvents, isError: is_hh_error,
      })
    if (recovered.interruptedCallIds.length && !notifiedInterruptedHistory.has(owner.id)) {
      notifiedInterruptedHistory.add(owner.id)
      report({ source: "chat_workspace", operation: "history_recovery",
        type: "incomplete_history",
        message: "Phiên trước bị gián đoạn giữa tool call. Đã bỏ qua Request cuối chưa hoàn tất trong ngữ cảnh model để gửi tiếp. Tool con có thể đã sửa file; hãy kiểm tra trạng thái file trước khi yêu cầu sửa lại. DB và lịch sử hiển thị vẫn nguyên vẹn.",
        data: [{ conversationId: owner.id, sendIds: recovered.interruptedSendIds,
          callIds: recovered.interruptedCallIds }], causes: [] }, owner.id)
    }
    const historyBootstrap = { messages: recovered.messages }
    control.trace?.("history_ready")
    if (typeof input.items.model_id !== "string") throw error("send", "Missing model selection")
    if (["access", "filesystem_mode", "host_loopback", "read_only_folders",
      "tool_definitions", "tools", "write_paths"].some(key => Object.hasOwn(input.items, key)))
      throw error("send", "Composer must not send tool or permission policy to Root Backend")
    const modelSelection = { model_id: input.items.model_id,
      ...(typeof input.items.reasoning_effort === "string"
        ? { reasoning_effort: input.items.reasoning_effort } : {}) }
    control.modelSelection = Object.freeze(modelSelection)
    // Chat's resident Tool Dispatcher already acquired the authoritative
    // locked policy and executor; Root receives this trusted Send route only.
    const toolExecution = preparedToolExecution(owner.id, input.id)
    // The network snapshot serves only the pre-Workspace standalone terminal
    // path. In production Chat owns terminal policy and Root never uses its
    // network selection to find or control a Chat-local terminal daemon.
    control.trace?.("model_selected_workspace_executor_ready")
    const selected = preparedModel(owner.id, input.id)
    const profile = selected.profile
    const current = sessionCurrentFromInput(input, profile.vendor, attachMcpReferences)
    const transcript = presentation ? null : createTranscript(createTranscriptPorts(tokenDocument))
    const outcome = createSendOutcome(owner.id, input.id, is_hh_error)
    const imageJobs = new Set<Promise<void>>()
    const seenOutputImages = new Set<string>()
    const imageHandles = new Map<string, ImageGenerationHandle>()
    const generatedRows: ChatRenderItem[] = []
    let imageFailure: unknown
    const sendStartedAtMs = control.sendStartedAtMs ?? Date.now()
    loopClocks.set(durationKey(owner.id, input.id), { startedAtMs: sendStartedAtMs })
    if (transcript) transcript.validateProfile(profile)
    // Chat starts its Token DSL from the prepared profile before it posts this
    // Send to Root. Root never makes a reverse presentation.begin call.
    const buffer = dispatcher.sessionBuffer(owner.id, input.id)
    // Session C++ alone emits the original tool_snapshot/tool_call and, after
    // consuming Chat's raw Tool Result, the canonical tool_result EventPort.
    // Root transports these events unchanged over authenticated SSE; Chat
    // unwraps and feeds its original Tool Status DSL/DB event dispatcher.
    // Render the user row at Send start. All Session events are held in RAM
    // until EOF checkpoint; the UI owns retraction on terminal failure.
    present(render(owner.id, {
      type: "user", id: userRowId(owner.id, input.id), inputId: input.id,
      content: input.text, timestampMs: sendStartedAtMs,
      ...(input.images?.length ? { images: input.images } : {}),
    }, true))
    let nativeSessionEndedAtMs: number | undefined
    let exactDurationPublished = false
    const publishExactDuration = () => {
      if (exactDurationPublished || nativeSessionEndedAtMs === undefined) return
      if (!Number.isSafeInteger(nativeSessionEndedAtMs) || nativeSessionEndedAtMs < 0) return
      const firstObserved = firstAiRowAtMs(owner.id, input.id)
      // Native EOF may be delivered before the one final AI row is marked,
      // or an older Session may have no marker at all. The required legacy
      // firstAiRowAtMs field falls back to admission time; true Send elapsed
      // always uses sendStartedAtMs and actions still require the SQLite seal.
      const first = firstObserved !== undefined && firstObserved <= nativeSessionEndedAtMs
        ? firstObserved : Math.min(sendStartedAtMs, nativeSessionEndedAtMs)
      exactDurationPublished = true
      const row = {
        id: sessionDurationRowId(owner.id, input.id), type: "session_duration",
        sendId: input.id, firstAiRowAtMs: first, sessionEndedAtMs: nativeSessionEndedAtMs,
        sendStartedAtMs: Math.min(sendStartedAtMs, nativeSessionEndedAtMs),
      } as const
      pendingDurations.set(durationKey(owner.id, input.id), { owner: owner.id, sendId: input.id, row })
      present(render(owner.id, row, true))
    }
    const acceptEvents = (...events: SessionEvent[]): number => {
      // The native stream does not carry desktop_run_id. Stamp its Send owner
      // before BOTH live RAM and the durable buffer see the event; otherwise
      // warm history cannot validate the previous Session's exact checkpoint.
      const owned = events.map(event => ownedSessionEvent(
        event.source === "host_desktop" && event.type === "user_message"
          && object(event.data)
          ? { ...event, data: { ...event.data, send_started_at_ms: sendStartedAtMs } }
          : event, input.id))
      const cursor = buffer.push(...owned)
      flushFirstAiRow(owner.id, input.id)
      const clock = loopClocks.get(durationKey(owner.id, input.id))
      if (clock) for (const event of owned) {
        const referenceLoop = event.references.find(ref => ref.type === "loop_id")?.value
        const dataLoop = object(event.data) ? event.data.loop_id : undefined
        const loopId = typeof referenceLoop === "string" && referenceLoop ? referenceLoop
          : typeof dataLoop === "string" && dataLoop ? dataLoop : undefined
        const timestamp = Number(event.timestamp_ms)
        if (loopId !== undefined && Number.isSafeInteger(timestamp) && timestamp >= 0) {
          clock.loopId = loopId
          clock.lastAtMs = timestamp
        }
      }
      for (const event of owned)
        if (event.source === "sessions_v2"
          && ["session_finished", "session_failed", "cancel_finished"].includes(event.type)
          && nativeSessionEndedAtMs === undefined) nativeSessionEndedAtMs = Number(event.timestamp_ms)
      publishExactDuration()
      for (const event of owned) {
        if (!durableSessionEvent(event)) continue
        const eventKey = JSON.stringify([input.id, event.kind, String(event.sequence),
          event.source, event.type, event.command_id === undefined ? null : String(event.command_id)])
        if (historical.seen.has(eventKey)) continue
        const normalized = normalizeRuntimeEvent({ ...event, references: [...event.references] }, config.protocolPath)
        historical.seen.add(eventKey)
        historical.events.push(structuredClone(event))
        historical.normalized.push(normalized)
      }
      return cursor
    }
    const imageHandle = (itemId: string): ImageGenerationHandle => {
      const existing = imageHandles.get(itemId)
      if (existing) return existing
      const handle = createImageGenerationHandle(owner.id, input.id, itemId, (row, initial) => {
        const generated: SessionEvent = {
          kind: "event", sequence: nextInterventionEventSequence(), timestamp_ms: Date.now(),
          source: "chat_workspace", level: 1, type: "generated_image",
          references: [{ type: "desktop_run_id", value: input.id }],
          data: { output_item_id: itemId, status: row.status, images: row.images },
        }
        acceptEvents(generated)
        if (initial && row.id)
          markFirstAiRow(owner.id, input.id, row.id, "generated_image", Number(generated.timestamp_ms))
        flushFirstAiRow(owner.id, input.id)
        present(render(owner.id, row, initial))
      })
      imageHandles.set(itemId, handle)
      return handle
    }
    const retryHandles = new Map<string, RetryHandle>()
    const retryHandle = (id: string): RetryHandle => {
      const found = retryHandles.get(id)
      if (found) return found
      const handle = createRetryHandle(id, (row, initial) => { present(render(owner.id, row, initial)) })
      retryHandles.set(id, handle)
      return handle
    }
    /** Both orchestrator backoff and native retry proofs enter one event
     * projection. No callback can directly set the displayed attempt count. */
    const projectRetryEvent = (event: SessionEvent) => {
      const id = event.source === "chat_workspace" && event.type === "retry_waiting"
        && object(event.data) && typeof event.data.origin_turn_id === "string"
        ? retryRowId(owner.id, input.id, event.data.origin_turn_id)
        : retryEventRowId(owner.id, input.id, event)
      if (!id) return
      const handle = retryHandle(id)
      const row = retryAttemptFailureRow(owner.id, input.id, event, handle.current())
        ?? retryWaitingRow(owner.id, input.id, event, handle.current())
        ?? retryRow(owner.id, input.id, event, handle.current())
      if (row) handle.apply(row)
    }
    buffer.observeSessionEvent(raw => {
      if (typeof raw.source === "string" && typeof raw.type === "string") {
        projectRetryEvent(raw as SessionEvent)
      }
    })
    const settleRetry = (handle: RetryHandle, status: "completed" | "failed") => {
      if (!handle.settle(status, Date.now())) return
      const row = handle.current()!
      // Durable display receipt: native request_retry_finished is not emitted
      // until the full streaming Request completes. A confirmed model response
      // already proves the retry succeeded, including across DB restoration.
      acceptEvents({ kind: "event", sequence: nextInterventionEventSequence(),
        timestamp_ms: row.lifecycle!.finishedAtMs!, source: "chat_workspace",
        level: 2, type: "retry_display_settled",
        references: [{ type: "desktop_run_id", value: input.id }],
        data: { row } })
    }
    const api = createSessionApi({ registry: registryWithOwnership, workspace_path: owner.repositoryPath,
      normalize_error,
      max_request_retries: maxRequestRetries(),
      on_retry_waiting: ({ attempt, maximum, waitMs, failedTurnId, originTurnId }) => {
        const at = Date.now()
        const event: SessionEvent = { kind: "event",
          sequence: nextInterventionEventSequence(), timestamp_ms: at,
          source: "chat_workspace", level: 2, type: "retry_waiting",
          references: [{ type: "desktop_run_id", value: input.id }],
          data: { upcoming_attempt: attempt, maximum, failed_turn_id: String(failedTurnId),
            origin_turn_id: String(originTurnId), wait_until_ms: at + waitMs } }
        // Always enqueue the explicit event in the standard dispatcher lane
        // for projection; no optimistic row or independent count.
        acceptEvents(event)
      },
      on_pause_state: state => publishPauseState(owner.id, input.id, state),
      preflight_cancel_signal: control.cancelBeforeNative.signal,
      runtime_config_path: config.runtimePath, conversation_db_directory: config.databaseRoot,
      ...(owner.directory === join(config.databaseRoot, owner.id) ? {
        conversation_directory: owner.directory, repository_file: owner.repositoryFile,
      } : {}),
      history_bootstrap: historyBootstrap,
      previous_context_checkpoint: previousContextCheckpoint(historical.events),
      protocol_registry_path: config.protocolPath,
      session_current: current,
      on_session_config: async nativeConfig => {
        // Session configuration is a pre-native diagnostic receipt, NOT a
        // user message. Keep its independent, idempotent DB commit.
        const event = sessionConfigEvent(owner.id, input.id, nativeConfig, nextInterventionEventSequence())
        const receipt = await invoke(database, "append_delivery", { ...locationFor(owner.id),
          protocol_registry_path: config.protocolPath,
          delivery_id: JSON.stringify(["session_config", owner.id, input.id]), event })
        if (!object(receipt) || receipt.stored !== true)
          throw error("session_config", "Database did not confirm the session config row")
        // session_config is committed on its own pre-native DB lane, not via
        // the Session event buffer. Mirror that confirmed receipt in canonical
        // RAM so the next warm Send sees the same checkpoint provenance as a
        // cold SQLite restore; never append it to the Session stream again.
        historical.events.push(structuredClone(event))
        historical.normalized.push(normalizeRuntimeEvent(
          { ...event, references: [...event.references] }, config.protocolPath))
        control.trace?.("session_config_stored")
      },
      on_user_message_request_accepted: proof => commitInterventionProof(interventionQueue, proof,
        { conversationId: owner.id, sendId: input.id, modelId: input.items.model_id as string,
          provider: profile.vendor }, {
          render: (conversationId, row) => render(conversationId, row, true),
          follow: event => { acceptEvents(event) },
          persistenceError: cause => { report(cause, owner.id) },
          nextSequence: nextInterventionEventSequence,
          confirmed: (draft, inclusion) => emit({ type: "draft_confirmed", conversationId: owner.id,
            draft, ...(inclusion === undefined ? {} : { inclusion }) }),
        }),
      request_workspace_access: async request => {
        const approvalControl = controls.get(owner.id)
        if (closing() || !approvalControl || approvalControl.sendId !== input.id || approvalControl.requested || request.signal.aborted)
          return false
        // Chat owns the persisted filesystem mode and the active permission
        // lease. Root sees only the resulting action, never the mode/policy.
        const decision = presentation
          ? await presentation.call("permission.workspace_decision", {
            conversationId: owner.id, sendId: input.id, path: request.path,
          }) : { action: "prompt", path: request.path }
        if (!object(decision) || !["deny", "grant", "prompt"].includes(String(decision.action))
          || decision.action !== "deny" && (typeof decision.path !== "string" || !decision.path))
          throw error("workspace_access", "Chat returned an invalid access decision")
        if (decision.action === "deny") return false
        const canonicalPath = decision.path as string
        if (decision.action === "grant") return canonicalPath
        if (workspaceApprovals.has(request.requestId))
          throw error("workspace_access", "Duplicate workspace approval identity")
        const approval: WorkspaceAccessApproval = {
          requestId: request.requestId, conversationId: owner.id,
          sendId: input.id, toolCallId: request.toolCallId, path: canonicalPath,
          ...(request.reason ? { reason: request.reason } : {}),
        }
        // approve_tool has not run yet, so native tool_snapshot is not emitted.
        // Seed the exact native-correlated row NOW; without it the renderer's
        // inline ToolGroupScroll has no place to show consent controls.
        const rowId = toolRowId(owner.id, input.id, String(request.turnId), request.toolCallId)
        if (!idsFor(owner.id).has(rowId)) void render(owner.id, {
          id: rowId, type: "tool", name: "RequestWorkspaceAccess", callId: request.toolCallId,
          payload: { status: "running", path: canonicalPath },
          lifecycle: { status: "running", startedAtMs: Date.now() },
        }, true)
        return new Promise<string | false>(resolve => {
          const abort = () => { finishWorkspaceApproval(request.requestId, false) }
          workspaceApprovals.set(request.requestId, { approval, rowId,
            resolve: accepted => resolve(accepted ? canonicalPath : false),
            signal: request.signal, abort })
          request.signal.addEventListener("abort", abort, { once: true })
          if (request.signal.aborted || closing() || controls.get(owner.id)?.requested) abort()
          else emit({ type: "workspace_access_requested", approval })
        })
      },
      authorize_workspace_write: async path => {
        if (!presentation) throw error("workspace_access", "Chat executor transport is unavailable")
        const result = await presentation.call("executor.grant_workspace", {
          conversationId: owner.id, sendId: input.id, path,
        })
        if (!object(result) || result.granted !== true)
          throw error("workspace_access", "Chat Backend did not confirm the executor grant")
      },
      request_extension_deploy: async request => {
        const approvalControl = controls.get(owner.id)
        if (closing() || !approvalControl || approvalControl.sendId !== input.id || approvalControl.requested || request.signal.aborted)
          return false
        if (extensionApprovals.has(request.requestId))
          throw error("extension_deploy", "Duplicate deploy approval identity")
        const approval: ExtensionDeployApproval = {
          requestId: request.requestId, conversationId: owner.id,
          sendId: input.id, toolCallId: request.toolCallId,
          extensionId: request.extensionId, install: request.install,
        }
        return new Promise<boolean>(resolve => {
          const abort = () => { finishExtensionApproval(request.requestId, false) }
          extensionApprovals.set(request.requestId, { approval, resolve, signal: request.signal, abort })
          request.signal.addEventListener("abort", abort, { once: true })
          if (request.signal.aborted || closing() || controls.get(owner.id)?.requested) abort()
          else emit({ type: "extension_deploy_requested", approval })
        })
      },
      request_terminal_unsandboxed: async request => {
        const approvalControl = controls.get(owner.id)
        if (closing() || !approvalControl || approvalControl.sendId !== input.id
          || approvalControl.requested || request.signal.aborted) return false
        if (terminalApprovals.has(request.requestId))
          throw error("terminal_unsandboxed", "Duplicate TerminalRun approval identity")
        const approval: TerminalUnsandboxedApproval = {
          requestId: request.requestId, conversationId: owner.id,
          sendId: input.id, toolCallId: request.toolCallId,
          commands: [...request.commands],
          ...(request.childIndex === undefined ? {} : { childIndex: request.childIndex, childId: request.childId }),
        }
        return new Promise<boolean>(resolve => {
          const abort = () => { finishTerminalApproval(request.requestId, false) }
          terminalApprovals.set(request.requestId, { approval, resolve, signal: request.signal, abort })
          request.signal.addEventListener("abort", abort, { once: true })
          if (request.signal.aborted || closing() || controls.get(owner.id)?.requested) abort()
          else emit({ type: "terminal_unsandboxed_requested", approval })
        })
      },
      authorize_terminal_unsandboxed: async request => {
        if (!presentation) throw error("terminal_unsandboxed", "Chat executor transport is unavailable")
        const result = await presentation.call("executor.grant_terminal", {
          conversationId: owner.id, sendId: input.id,
          turnId: String(request.turnId), toolIndex: String(request.toolIndex),
          toolCallId: request.toolCallId, commands: [...request.commands],
          ...(request.childIndex === undefined ? {} : { childIndex: request.childIndex }),
        })
        if (!object(result) || result.granted !== true)
          throw error("terminal_unsandboxed", "Chat Backend did not confirm the one-call terminal grant")
      },
      extension_control: (request, signal) => extensionControl(request, signal,
        { error, object, normalizeError: normalize_error }),
      send_message: message => sendMessage(owner.id, input.id, message),
      list_conversations: () => listConversations(owner.id, input.id),
      terminal_delta: terminal && { endpoint: terminal.endpoint, address: terminal.address },
      tool_execution: toolExecution,
      prepared_static_config: selected.staticConfig,
      prepared_model_provider: selected.provider,
      context_prompt: config.context(owner.repositoryPath),
    })
    const summaryRows = new Map<string, ChatRenderItem>()
    let failure: unknown
    try {
      // Native commands are now authoritative; Cancel from here must be sent
      // through Session V2 rather than ending the Host preflight locally.
      if (control.cancelBeforeNative.signal.aborted) throw cancelledInPreflight
      await api.send({ type: "send", id: input.id, text: attachMcpReferences(input.text, input.mcpMentions), images: input.images,
        conversation_id: owner.id,
        items: { model_id: input.items.model_id,
          ...(typeof input.items.reasoning_effort === "string" ? { reasoning_effort: input.items.reasoning_effort } : {}) } }, {
        push(...events: SessionEvent[]) {
          // A presentation/parser failure must not lose the raw event: this
          // handoff is synchronous and does not wait for the database lane.
          // A native Request attempt does not prove model acceptance. Only the
          // native token/tool evidence event makes the user turn irreversible.
          if (events.some(event => event.source === "sessions_v2"
            && event.type === "model_response_started"))
            control.modelResponded = true
          const cursor = acceptEvents(...events)
          for (const event of events) {
            outcome.observe(event)
            if (event.source === "provider" && event.type === "image_generation_activity"
              && object(event.data) && event.data.phase === "request"
              && typeof event.data.id === "string" && event.data.id
              && (event.data.status === "running" || event.data.status === "generating"
                || event.data.status === "failed")) {
              const handle = imageHandle(event.data.id)
              if (event.data.status === "failed") handle.fail()
              else handle.update(event.data.status)
            }
            // The selected model_protocol DSL already normalized provider
            // output into output_images. Store binary bytes as private assets,
            // not synthetic function calls or Base64-bearing UI rows.
            try {
              for (const image of projectGeneratedImages(event)) {
                if (seenOutputImages.has(image.key)) continue
                seenOutputImages.add(image.key)
                const job = (async () => {
                  const asset = await uploadImage(owner.directory, (async function* () { yield image.bytes })())
                  const handle = imageHandle(image.key)
                  if (!handle.finish([asset]))
                    throw error("image_output", "Image generation handle was already finalized",
                      [{ itemId: image.key }])
                  generatedRows.push({ id: handle.id, type: "generated_image", status: "completed", images: [asset] })
                })()
                imageJobs.add(job)
                void job.catch(cause => { imageFailure ??= cause }).finally(() => imageJobs.delete(job))
              }
            } catch (cause) { imageFailure ??= cause }
            if (event.source === "sessions_v2" && event.type === "mcp_error" && object(event.data) && is_hh_error(event.data.error))
              report(event.data.error, owner.id)
            const summary = summaryRow(owner.id, input.id, event)
            if (summary) {
              const previous = summaryRows.get(summary.id!)
              const row = summaryRow(owner.id, input.id, event, previous)
              if (row) {
                summaryRows.set(row.id!, row)
                present(render(owner.id, row, !previous))
              }
            }
            const cancellation = cancelRow(owner.id, input.id, event)
            if (cancellation) {
              const previous = cancellation.id ? cancelRows.get(cancellation.id) : undefined
              if (previous?.type === "tool" && previous.lifecycle && cancellation.lifecycle)
                cancellation.lifecycle.startedAtMs = previous.lifecycle.startedAtMs
              if (cancellation.id) cancelRows.set(cancellation.id, cancellation)
              // An allocated command already has its own pending row. Append
              // only when that event was the first observable signal.
              present(render(owner.id, cancellation, !previous))
            }
            // This turn now has real model output. Stop the retry animation
            // without waiting for the rest of the reply or subsequent tools.
            if (event.source === "sessions_v2" && event.type === "model_response_started")
              for (const handle of retryHandles.values())
                if (retryModelConfirmed(event, handle.current())) settleRetry(handle, "completed")
            if (event.source === "sessions_v2" && (event.type === "session_finished"
              || event.type === "session_failed" || event.type === "cancel_finished")) {
              const currentControl = controls.get(owner.id)
              if (currentControl?.sendId === input.id) currentControl.ended = true
            }
            const usage = contextUsageFromEvent(event)
            if (usage !== null) {
              usages.set(owner.id, usage)
              emit({ type: "context_usage", conversationId: owner.id, usage })
            }
            // Presentation is delivered before awaiting SQLite writes.
            for (const row of transcript?.consume(owner.id, input.id, event, profile) ?? []) {
              if (row.id && row.content.trim().length > 0)
                markFirstAiRow(owner.id, input.id, row.id, row.type, Number(event.timestamp_ms))
              flushFirstAiRow(owner.id, input.id)
              present(render(owner.id, row, true))
            }
            // A single native batch can contain the first text row AND the
            // Session EOF. The marker is authored after consuming the text;
            // finalize then, not only during the earlier buffer push.
            publishExactDuration()
          }
          return cursor
        },
      }, sessionControl => {
        if (sessionControl.conversationId !== owner.id)
          throw error("cancel", "Session control owner does not match conversation", [
            { expected: owner.id, actual: sessionControl.conversationId },
          ])
        const nativeControl = controls.get(owner.id)
        if (!nativeControl || nativeControl.sendId !== input.id) throw error("cancel", "Session control belongs to another Send")
        nativeControl.phase = "native"
        nativeControl.cancel = () => sessionControl.cancel(commandId => {
          const row = pendingCancelRow(owner.id, input.id, commandId)
          const previous = cancelRows.get(row.id!)
          if (previous) return
          cancelRows.set(row.id!, row)
          void render(owner.id, row, true)
        })
        nativeControl.pause = () => sessionControl.pause()
        nativeControl.resume = () => sessionControl.resume()
        nativeControl.enqueueUserMessage = (id, content) => sessionControl.enqueueUserMessage(id, content)
        nativeControl.resolveReady()
        // Cancel may be requested before native control registration. Always
        // use the owner wrapper so the allocated native command ID receives
        // the same visible Cancel row as an ordinary Stop click.
        if (nativeControl.requested) void nativeControl.cancel().catch(cause => report(cause, owner.id))
      })
      control.trace?.("native_and_access_released")
      await Promise.allSettled([...imageJobs])
      for (const handle of imageHandles.values()) handle.fail()
      if (imageFailure !== undefined) throw imageFailure
      // A native runtime may reach EOF while its provider emitted no final
      // content. That is NOT a successful Send, even if Session returned.
      const remoteTextRows = presentation
        ? await presentation.call("presentation.finish", {
          conversationId: owner.id, sendId: input.id,
          through: buffer.push(),
        }) : null
      if (remoteTextRows !== null && (!Array.isArray(remoteTextRows)
        || remoteTextRows.some(row => !object(row) || row.type !== "reply" && row.type !== "thinking"
          || typeof row.content !== "string")))
        throw error("presentation_finish", "Workspace Token DSL returned invalid transcript rows")
      outcome.verify([...(remoteTextRows === null ? transcript?.rows() ?? []
        : remoteTextRows as ChatRenderItem[]), ...generatedRows])
    } catch (cause) { for (const handle of imageHandles.values()) handle.fail(); failure = cause }
    finally {
      // An interrupted backoff (notably Cancel before retry_request reaches
      // native) has no native completion event. Settle its existing UI handle
      // exactly once and save an explicit projection receipt for DB reloads.
      for (const handle of retryHandles.values()) {
        settleRetry(handle, failure === undefined ? "completed" : "failed")
      }
      // Include actual successful edits even when the provider later failed or
      // the user cancelled. No guessed or unpaired tool result enters the diff.
      try {
        const changeRow = presentation
          ? await presentation.call("file_changes.finish", {
            conversationId: owner.id, sendId: input.id, through: buffer.push(),
          }) as ChatRenderItem | null
          : null
        if (changeRow && (!object(changeRow) || changeRow.type !== "file_changes"
          || changeRow.id !== `file-changes:${owner.id}:${input.id}`))
          throw error("file_changes", "Workspace returned an invalid File Changes row")
        if (changeRow) {
          const changeEvent: SessionEvent = { kind: "event", sequence: nextInterventionEventSequence(),
            timestamp_ms: Date.now(), source: "chat_workspace", level: 2, type: "file_changes",
            references: [{ type: "desktop_run_id", value: input.id }], data: { row: changeRow } }
          acceptEvents(changeEvent)
          present(render(owner.id, changeRow, true))
        }
      } catch (cause) {
        if (failure === undefined) failure = cause
        else report(cause, owner.id)
      }
      rejectWorkspaceApprovals(owner.id, input.id)
      rejectExtensionApprovals(owner.id, input.id)
      rejectTerminalApprovals(owner.id, input.id)
    }
    // Session completion is a RAM/native fact, never an SQLite commit. The
    // dispatcher already owns a durable retry queue and reports its own
    // persistence problems without altering the active Send's lifecycle.
    // An API error is not proof that native actually closed. Only seal when
    // the Send completed or the native close_runtime callback cleared owner.
    for (const row of transcript?.finish() ?? []) present(render(owner.id, row))
    await Promise.allSettled([...presentationWrites])
    control.trace?.("presentation_flushed")
    if (failure === undefined && presentationFailure !== undefined)
      failure = normalize_error(presentationFailure, { source: "chat_workspace", operation: "render_send" })
    if (failure !== undefined && !control.modelResponded && !runtimes.has(owner.id)) {
      // Native request_start is just an attempt. The first model token/tool
      // call is the only native proof that commits this user turn.
      if (buffer.markFailedUserMessage(input.id)) {
        control.unacceptedMarked = true
        for (const event of historical.events)
          if (event.source === "host_desktop" && event.type === "user_message"
            && object(event.data) && event.data.input_id === input.id)
            event.data = { ...event.data, user_message_failed: true,
              user_message_failure_stage: "before_request" }
      }
    }
    // Durable checkpoint belongs to the lifecycle handoff, AFTER native/access
    // release proof. SQLite staging starts only AFTER terminal activity.
    if (failure !== undefined) throw failure
    if (owner.title === "Cuộc trò chuyện mới") {
      const title = input.text.trim().slice(0, 100)
      // The root catalog is the authority for the title after restart. A
      // successful native Send must not become failed just because its sidebar
      // title update cannot be persisted; retain the original default and
      // report the failed preference write instead.
      if (title) {
        try {
          await persistFirstTitle(owner, title)
          owner.title = title
        } catch (cause) { report(cause, owner.id) }
      }
    }
    emit({ type: "catalog", conversations: catalog() })
  }
  return {
    runSend, cancelledInPreflight, refreshFinalized,
    hasPendingDuration(owner: string) {
      for (const pending of pendingDurations.values()) if (pending.owner === owner) return true
      for (const key of pendingSeals) if (key.startsWith("[" + JSON.stringify(owner) + ",")) return true
      return false
    },
    checkpointHandoff: async (owner: string, sendId: string, nativeClosed: boolean) => {
      if (nativeClosed) {
        await publishLoopDurationAtHandoff(owner, sendId)
        // This is an application-owned finalization proof. Unlike native
        // session_finished, it is authored only at the post-close handoff,
        // after file-change result rows and user retraction settled.
        // Conversation Store seals atomically at the END of the EOF batch,
        // including native terminal frame receipts.
        dispatcher.sessionBuffer(owner, sendId).push({
          kind: "event", sequence: nextInterventionEventSequence(),
          timestamp_ms: Date.now(), source: "chat_workspace", level: 2,
          type: "send_handoff_ready",
          references: [{ type: "desktop_run_id", value: sendId }],
          data: { version: 1 },
        })
      }
      try {
        return await dispatcher.checkpointSession(owner, sendId, { flush: false })
      } finally {
        loopClocks.delete(durationKey(owner, sendId))
      }
    },
    flushCompleted(owner: string, sendId: string) {
      // Native close and RAM handoff already released this Send. Copy/feedback
      // becomes available only after the real SQLite Session/PTY commit ACK,
      // followed by a second durable receipt in the same DB. A failed flush
      // never grants completion; the dispatcher retains its replay journal.
      const key = durationKey(owner, sendId)
      pendingSeals.add(key)
      void (async () => {
        await dispatcher.flushSession(owner, sendId)
        const receipt = await invoke(database, "seal_send", { ...locationFor(owner), send_id: sendId })
        if (!object(receipt) || typeof receipt.sealed !== "boolean"
          || receipt.through_position !== null && typeof receipt.through_position !== "string")
          throw error("seal_send", "Invalid persisted Send receipt")
        if (!receipt.sealed) throw error("seal_send", "Final Session SQLite receipt was not sealed")
        await publishFinalized(owner, sendId)
        pendingSeals.delete(key)
      })().catch(cause => { report(cause, owner) })
    },
    /** Called only after native close proof when execution exited early. */
    async retractUnaccepted(owner: string, sendId: string, control: ActiveControl) {
      if (control.modelResponded || control.unacceptedMarked) return
      const buffer = dispatcher.sessionBuffer(owner, sendId)
      if (!buffer.markFailedUserMessage(sendId)) return
      control.unacceptedMarked = true
      const historical = historyRAM.get(owner)
      for (const event of historical?.events ?? [])
        if (event.source === "host_desktop" && event.type === "user_message"
          && object(event.data) && event.data.input_id === sendId)
          event.data = { ...event.data, user_message_failed: true,
            user_message_failure_stage: "before_request" }
    },
    forget(owner: string) { historyRAM.delete(owner); notifiedInterruptedHistory.delete(owner) },
    clear() { historyRAM.clear(); notifiedInterruptedHistory.clear() },
    clearCancelRows(owner: string, sendId: string) {
      for (const id of cancelRows.keys()) if (id.startsWith(`cancel:${owner}:${sendId}:`)) cancelRows.delete(id)
    },
  }
}
