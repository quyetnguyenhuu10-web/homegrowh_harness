import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import type {
  PluginHandle, PluginRegistry, SessionEvent, SessionEventBuffer, SessionOptions, SessionSend,
  SessionControl, SessionInterventionReceipt, HHError,
} from "./session.types.js"
import { checkAccess, error, validateInput } from "./session.validate.js"
import { bindCodexEndpoint } from "./session.codex_endpoint.js"
import { externalWorkspaceDirectory } from "./session.workspace_access.js"
import { nextRetry } from "./retry_backoff.js"
import { reusablePreviousContext } from "./session.previous_context.js"

import type { TerminalDeltaHub } from "./terminal_delta.contract.js";
import { Worker } from "node:worker_threads";
import { createTerminalDeltaInboxOwner } from "./terminal_delta.shared_leaf.js";

/** Session's Public composition provides the worker entrypoint independently. */
export function createTerminalDeltaInbox(hub: TerminalDeltaHub, options: {
  address?: string;
  workerCount?: number;
  onError?: (cause: unknown) => void;
} = {}) {
  return createTerminalDeltaInboxOwner(hub,
    () => new Worker(new URL("./terminal_delta.worker.js", import.meta.url)), options);
}
export type { TerminalDeltaHub, TerminalDeltaFrame, TerminalDeltaBatch } from "./terminal_delta.contract.js";

export type { SessionOptions, SessionSend, SessionEvent, SessionEventBuffer, PluginRegistry, PluginHandle, AccessSelection, AccessLease, FilesystemMode, WorkspaceAccessRequest, ExtensionDeployRequest, TerminalUnsandboxedRequest, ExtensionControlRequest, SessionControl, SessionInterventionReceipt } from "./session.types.js";
export type { PreviousContextCheckpoint } from "./session.types.js";

type ObjectValue = Record<string, unknown>
type UInt64 = number | bigint
type CommandResponse = { command_id: UInt64; state: string; result: unknown }
type RequestStatus = {
  turn_id: UInt64
  model_finished: boolean
  tools_seen: UInt64
  tools_completed: UInt64
  next_tool: { tool_index: UInt64; ready: boolean; tool_call?: unknown } | null
  ready_tools?: Array<{ tool_index: UInt64; ready: boolean; tool_call: unknown }>
}

const object = (value: unknown): value is ObjectValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const uint64 = (value: unknown): value is UInt64 =>
  typeof value === "bigint" ? value >= 0n
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const same = (left: UInt64, right: UInt64): boolean => BigInt(left) === BigInt(right)
const extensionId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value)
const processExit = (cause: HHError): boolean => cause.type === "process_error"
  && cause.data.some(item => object(item) && item.api === "ChildProcess" && item.event === "exit"
    && typeof item.pid === "number" && Number.isSafeInteger(item.pid) && item.pid > 0
    && typeof item.executable === "string" && item.executable.length > 0)

async function resolvePlugin(registry: PluginRegistry, capability: string): Promise<PluginHandle> {
  const result = await registry.resolve(capability)
  if (result.error !== null) throw result.error
  if (!result.value || typeof result.value.invoke !== "function")
    throw error("resolve_plugin", "protocol_error", "Plugin registry returned no callable handle",
      [{ capability }])
  return result.value
}

async function invoke(handle: PluginHandle, name: string, input: ObjectValue): Promise<unknown> {
  const result = await handle.invoke(name, input)
  if (!result || typeof result !== "object" || !("error" in result))
    throw error(name, "protocol_error", "Plugin did not return a Result envelope")
  if (result.error !== null) throw result.error
  return result.value
}

function commandResult(value: unknown, name: string): CommandResponse {
  if (!object(value) || !uint64(value.command_id) || typeof value.state !== "string")
    throw error(name, "protocol_error", "Session command result is invalid")
  return { command_id: value.command_id, state: value.state, result: value.result }
}

function requestStatus(value: unknown): RequestStatus {
  if (!object(value) || !uint64(value.turn_id)
    || typeof value.model_finished !== "boolean"
    || !uint64(value.tools_seen) || !uint64(value.tools_completed)
    || !(value.next_tool === null || object(value.next_tool)
      && uint64(value.next_tool.tool_index) && typeof value.next_tool.ready === "boolean")
    || value.ready_tools !== undefined && (!Array.isArray(value.ready_tools)
      || value.ready_tools.some((item: unknown) => !object(item) || !uint64(item.tool_index)
        || typeof item.ready !== "boolean" || !object(item.tool_call))))
    throw error("request_status", "protocol_error", "Invalid Session V2 request status")
  return value as RequestStatus
}

function sessionEvent(value: unknown): SessionEvent {
  if (!object(value) || typeof value.kind !== "string"
    || !uint64(value.sequence) || !uint64(value.timestamp_ms)
    || typeof value.source !== "string" || typeof value.type !== "string"
    || !Number.isInteger(value.level) || !Array.isArray(value.references)
    || !value.references.every(reference => object(reference)
      && typeof reference.type === "string" && typeof reference.value === "string"))
    throw error("parse_event", "protocol_error", "Session plugin returned an invalid event")
  return value as SessionEvent
}

/** One Send gets one Session run and one caller-owned event buffer.
 * The Plugin Service owns registry/instances; this facade does not load plugins.
 * Different conversation IDs run independently, without an active/current slot.
 */
export function createSessionApi(options: SessionOptions) {
  const normalize_error = options.normalize_error
  if (typeof normalize_error !== "function")
    throw error("create_session", "configuration_error", "Canonical Session error normalizer is required")
  if (!options || !options.registry || typeof options.registry.resolve !== "function")
    throw error("create_session", "configuration_error", "An active Plugin Service registry is required")
  if (typeof options.acquire_access !== "function")
    throw error("create_session", "configuration_error", "Native repository access lease is required")
  if (options.filesystem_mode !== undefined && ![
    "workspace_rw_deny", "workspace_rw_ask", "workspace_rw_auto", "workspace_ro_ask",
  ].includes(options.filesystem_mode))
    throw error("create_session", "configuration_error", "Invalid filesystem mode")
  if (options.read_only_folders !== undefined && (!Array.isArray(options.read_only_folders)
    || options.read_only_folders.some(path => typeof path !== "string" || !path)))
    throw error("create_session", "configuration_error", "Invalid read-only directory list")
  if (options.host_loopback !== undefined && typeof options.host_loopback !== "boolean")
    throw error("create_session", "configuration_error", "Invalid localhost permission")
  if (options.terminal_delta !== undefined
    && (typeof options.terminal_delta.endpoint !== "string" || !options.terminal_delta.endpoint
      || typeof options.terminal_delta.address !== "string" || !options.terminal_delta.address
      || Buffer.byteLength(options.terminal_delta.address) > 128))
    throw error("create_session", "configuration_error", "Invalid shared terminal delta Message Hub route")
  if (options.mcp !== undefined && (typeof options.mcp.endpoint !== "string" || !options.mcp.endpoint
    || typeof options.mcp.address !== "string" || !options.mcp.address || Buffer.byteLength(options.mcp.address) > 128))
    throw error("create_session", "configuration_error", "Invalid trusted MCP Message Hub route")
  if (options.on_session_config !== undefined && typeof options.on_session_config !== "function")
    throw error("create_session", "configuration_error", "Invalid session config persistence callback")
  if (options.max_request_retries !== undefined && (!Number.isInteger(options.max_request_retries)
    || options.max_request_retries < 0 || options.max_request_retries > 5))
    throw error("create_session", "configuration_error", "max_request_retries must be 0..5")
  const active = new Set<string>()
  let userSequence = 0n
  return {
    async send(input: SessionSend, buffer: SessionEventBuffer,
      onControl?: (control: SessionControl) => void): Promise<void> {
      const validated = validateInput(input, options)
      if (!buffer || typeof buffer.push !== "function")
        throw error("send", "validation_error", "Session requires a writable event buffer")
      const owner = input.conversation_id
      if (active.has(owner))
        throw error("send", "state_error", "Conversation already has an active Send",
          [{ conversation_id: owner }])
      active.add(owner)
      try {
        const preflightCancelled = () => error("send", "cancelled_before_native",
          "Send was cancelled before the native Session was registered")
        const signal = options.preflight_cancel_signal
        const aborted = new Promise<true>(resolve => {
          if (signal?.aborted) resolve(true)
          else signal?.addEventListener("abort", () => resolve(true), { once: true })
        })
        const preflight = async <T>(work: Promise<T>): Promise<T> => {
          if (signal?.aborted) throw preflightCancelled()
          const result = await Promise.race([work.then(value => ({ value })), aborted])
          if (result === true || signal?.aborted) throw preflightCancelled()
          return result.value
        }
        // Resolve only when Send actually starts. Merely constructing a Host
        // facade must never connect to a plugin that is not ready yet.
        const [session, modelPlugin, database] = await preflight(Promise.all([
          resolvePlugin(options.registry, "session.runtime"),
          resolvePlugin(options.registry, "session.model"),
          resolvePlugin(options.registry, "database.events"),
        ]))
        // Model and permission must be selected by THIS Send, not a mutable
        // global active-model setting shared by unrelated conversations.
        const models = options.model_override === undefined ? await preflight(invoke(modelPlugin, "list_models", {
          runtime_config_path: options.runtime_config_path,
        })) : [{
          model_id: options.model_override.model_id,
          provider: options.model_override.provider,
          reasoning_efforts: options.model_override.reasoning_efforts,
        }]
        if (!Array.isArray(models))
          throw error("list_models", "protocol_error", "Session model list is invalid")
        const found = models.filter(item => object(item) && item.model_id === input.items.model_id)
        if (found.length !== 1 || !object(found[0]) || typeof found[0].provider !== "string")
          throw error("send", "validation_error", "Selected model is not registered",
            [{ model_id: input.items.model_id }])
        const model = found[0]
        const efforts = model.reasoning_efforts
        if (!Array.isArray(efforts) || efforts.some(item => typeof item !== "string"))
          throw error("list_models", "protocol_error", "Invalid model reasoning options")
        if (efforts.length > 0
          ? typeof input.items.reasoning_effort !== "string"
            || !efforts.includes(input.items.reasoning_effort)
          : input.items.reasoning_effort !== undefined)
          throw error("send", "validation_error", "Reasoning effort is not supported by the selected model")

        // The current user input enters Session RAM before native starts.
        // SQLite only receives the Session's checkpoint at EOF.
        const databaseFile = await preflight(checkAccess(validated.repositoryFile, options.workspace_path,
          validated.access, normalize_error))
        const dbArgs = {
          directory: validated.directory,
          file: databaseFile,
          protocol_registry_path: options.protocol_registry_path,
        }
        const timestamp = BigInt(Date.now())
        userSequence = timestamp > userSequence ? timestamp : userSequence + 1n
        const history = options.history_bootstrap ?? await preflight(invoke(database, "read_normalized_history_all", dbArgs))
        if (!object(history) || !Array.isArray(history.messages))
          throw error("read_normalized_history_all", "protocol_error",
            "Database returned an invalid prior Session history")
        const userMessage: SessionEvent = {
          kind: "event", sequence: userSequence, timestamp_ms: timestamp,
          source: "host_desktop", level: 2, type: "user_message",
          references: [{ type: "conversation_id", value: owner }],
          data: { content: input.text, input_id: input.id,
            ...(input.images?.length ? { images: input.images } : {}),
            provider: model.provider, model_id: input.items.model_id },
        }
        buffer.push(userMessage)
        // The canonical history is DB-owned. The current user input is NOT:
        // Chat Workspace supplies it directly from the incoming UI request.
        const current = options.session_current
        if (!object(current) || !Array.isArray(current.messages)
          || current.messages.length !== 1 || !object(current.messages[0])
          || current.messages[0].role !== "user"
          || current.model_id !== input.items.model_id)
          throw error("session_current", "configuration_error",
            "Chat Workspace must supply the current user message for this Send")

        const config = await preflight(invoke(session, "build_session_config", {
          workspace_path: options.workspace_path,
          runtime_config_path: options.runtime_config_path,
          model_id: input.items.model_id,
          ...(options.model_override ? { model_override: options.model_override } : {}),
          history: history.messages,
          session_current: current,
          terminal_owner_id: owner,
          conversation_db_path: validated.directory,
        }))
        if (!object(config) || !object(config.model) || typeof config.model.url !== "string"
          || !object(config.protocol) || !object(config.tools)
          || !object(config.conversation) || !object(config.context) || !object(config.runtime))
          throw error("build_session_config", "protocol_error", "Session plugin returned invalid config")
        // build_session_config intentionally selects the model without editing
        // global settings.toml. The per-Send reasoning choice is local.
        const baseNativeConfig = {
          ...config,
          protocol: config.protocol,
          tools: config.tools,
          context: config.context,
          model: { ...config.model,
            url: bindCodexEndpoint(config.model.url, input.items.model_id, owner),
            ...(input.items.reasoning_effort === undefined
              ? {} : { reasoning_effort: input.items.reasoning_effort }) },
          conversation: { ...config.conversation, terminal_owner_id: owner,
            conversation_id: owner,
            ...(options.mcp === undefined ? {} : { mcp_endpoint: options.mcp.endpoint, mcp_address: options.mcp.address }),
            ...(options.terminal_delta === undefined ? {} : {
              terminal_delta_endpoint: options.terminal_delta.endpoint,
              terminal_delta_address: options.terminal_delta.address,
            }),
            conversation_db_path: validated.directory,
            ...(options.context_prompt === undefined ? {}
              : { context_prompt: options.context_prompt }) },
          runtime: { ...config.runtime, network_access: validated.access.network_access,
            host_loopback: options.host_loopback === true,
            workspace_read_only: options.filesystem_mode === "workspace_ro_ask",
            ...(options.read_only_folders?.length || Array.isArray(config.runtime.filesystem_permissions)
              && config.runtime.filesystem_permissions.length ? { filesystem_permissions: [
                ...(Array.isArray(config.runtime.filesystem_permissions) ? config.runtime.filesystem_permissions : []),
                ...(options.read_only_folders ?? []).map(path => ({ path, access: "read_only" as const })),
              ] } : {}) },
        }
        const carried = reusablePreviousContext(options.previous_context_checkpoint, baseNativeConfig)
        const nativeConfig = carried === undefined ? baseNativeConfig
          : { ...baseNativeConfig, context: { ...baseNativeConfig.context,
              previous_request_context_usage: carried.used,
              previous_history_message_count: carried.historyMessageCount,
              previous_history_fingerprint: carried.historyFingerprint } }
        // TUI holds an exclusive repo.json lock through the entire native
        // Session. The read in checkAccess is not sufficient by itself:
        // acquire/revalidate a Host-native lease before registering native.
        // A successfully acquired repository lock must always be released,
        // including when cancellation arrives while lock acquisition waits.
        const lease = await options.acquire_access({
          repository_file: validated.repositoryFile,
          runtime_config_path: options.runtime_config_path,
          selected_access: validated.access,
          selected_host_loopback: options.host_loopback === true,
        })
        let failed: unknown = null
        try {
          if (!lease || typeof lease.close !== "function"
            || lease.network_access !== validated.access.network_access
            || (lease.host_loopback ?? false) !== (options.host_loopback === true))
            throw error("acquire_access", "permission_denied",
              "Repository lock did not confirm the selected network permission")
          if (signal?.aborted) throw preflightCancelled()
          // Diagnostic config must be durable before opening the native
          // runtime. Delaying the user's chat bubble does not change this.
          if (options.on_session_config)
            await preflight(options.on_session_config(structuredClone(nativeConfig)))
          await runSession(session, owner, input.id, options, nativeConfig, buffer, onControl)
        } catch (cause) { failed = cause }
        try { await lease?.close?.() }
        catch (cause) {
          throw {
            source: "desktop_session", operation: "release_access", type: "cleanup_error",
            message: "Failed to release the conversation repository lock",
            data: [{ conversation_id: owner }],
            causes: [
              ...(failed === null ? [] : [normalize_error(failed, {
                source: "desktop_session", operation: "run_session",
              })]),
              normalize_error(cause, { source: "desktop_session", operation: "release_access" }),
            ],
          } satisfies HHError
        }
        if (failed !== null) throw failed
      } catch (cause) {
        throw normalize_error(cause, { source: "desktop_session", operation: "send",
          data: [{ conversation_id: owner, input_id: input.id }] })
      } finally {
        active.delete(owner)
      }
    },
  }
}

/** Public Session choreography follows TUI's register -> request/tool loop ->
 * close/release protocol. A single event reader forwards EVERY parsed EventPort
 * event to the caller (including lifecycle, provider, tool and command events).
 */
async function runSession(session: PluginHandle, owner: string, sendId: string, options: SessionOptions,
  config: ObjectValue, buffer: SessionEventBuffer,
  onControl?: (control: SessionControl) => void): Promise<void> {
  const normalize_error = options.normalize_error
  const opened = await invoke(session, "open_persistent_runtime", {
    settings_path: options.runtime_config_path, terminal_owner_id: owner,
  })
  if (!object(opened) || !uint64(opened.runtime_id) || same(opened.runtime_id, 0n)
    || !uint64(opened.next_command_id) || same(opened.next_command_id, 0n))
    throw error("open_persistent_runtime", "protocol_error", "Runtime lease response is invalid")
  const runtimeId = opened.runtime_id
  let commandId = BigInt(opened.next_command_id)
  let completed = false
  let registered = false
  let terminalCommand: bigint | null = null
  let cancelCommand: bigint | null = null
  let cancelIssued = false
  let pauseState: "running" | "pausing" | "paused" | "resuming" = "running"
  let pauseCommand: bigint | null = null
  let resumeCommand: bigint | null = null
  let nativeLoopId: string | null = null
  const approvalAbort = new AbortController()
  let cancelFinished = false
  let cancelError: unknown = null
  let reader: Promise<void> | null = null
  let readerError: unknown = null
  let activity = 0
  let wake: (() => void) | null = null
  const signal = () => {
    activity++
    const waiter = wake
    wake = null
    waiter?.()
  }
  const waitForActivity = async (version: number) => {
    if (activity !== version) return
    await new Promise<void>(resolve => {
      if (activity !== version) resolve()
      else wake = resolve
    })
  }
  const command = async (name: string, args: ObjectValue = {}): Promise<CommandResponse> => {
    const id = commandId++
    if (name === "close") terminalCommand = id
    return commandResult(await invoke(session, name,
      { runtime_id: runtimeId, command_id: id, ...args }), name)
  }
  let retries = 0
  let originTurnId: UInt64 | null = null
  const retryErrors: HHError[] = []
  const retryMaximum = options.max_request_retries ?? 0
  const findRetry = (cause: unknown): HHError | null => {
    if (!object(cause)) return null
    if (cause.type === "request_retry_available" && Array.isArray(cause.causes)) return cause as HHError
    if (Array.isArray(cause.causes))
      for (const item of cause.causes) {
        const found = findRetry(item)
        if (found) return found
      }
    return null
  }
  const findRetryExhausted = (cause: unknown): boolean => {
    if (!object(cause)) return false
    if (cause.source === "sessions_v2" && cause.type === "request_retry_exhausted"
      && Array.isArray(cause.causes)) return true
    return Array.isArray(cause.causes) && cause.causes.some(findRetryExhausted)
  }
  const delayRetry = (milliseconds: number) => new Promise<void>((resolve, reject) => {
    if (approvalAbort.signal.aborted) { reject(error("retry_request", "cancelled", "Session cancelled")); return }
    const done = () => { clearTimeout(timer); approvalAbort.signal.removeEventListener("abort", abort); resolve() }
    const abort = () => { clearTimeout(timer); approvalAbort.signal.removeEventListener("abort", abort)
      reject(error("retry_request", "cancelled", "Session cancelled")) }
    const timer = setTimeout(done, milliseconds)
    approvalAbort.signal.addEventListener("abort", abort, { once: true })
  })
  const retryExhausted = (cause: unknown): HHError => {
    const latest = normalize_error(cause, { source: "desktop_session", operation: "request_status" })
    const original = retryErrors[0] ?? latest
    return { source: "desktop_session", operation: "retry_request", type: "dependency_error",
      message: `${original.message} — Thử lại thất bại sau ${retries} lần thử lại.`,
      data: [{ conversation_id: owner, send_id: sendId, retries, maximum: retryMaximum }],
      causes: [...retryErrors, latest] }
  }
  const statusWithRetry = async (): Promise<RequestStatus> => {
    for (;;) {
      try { return requestStatus((await command("request_status")).result) }
      catch (cause) {
        const available = findRetry(cause)
        const next = nextRetry(retries, retryMaximum)
        if (retries > 0 && retries === retryMaximum && !cancelIssued
          && findRetryExhausted(cause)) throw retryExhausted(cause)
        if (!available || !next || cancelIssued || cancelFinished) {
          // If a retried Request has already emitted a token or tool call, that
          // failure is outside retry scope: report it directly, even at max.
          if (available && !next && retries > 0 && !cancelIssued) throw retryExhausted(cause)
          throw cause
        }
        const data = available.data.find(value => object(value) && uint64(value.turn_id))
        if (!object(data) || !uint64(data.turn_id)) throw cause
        if (originTurnId === null) originTurnId = data.turn_id
        retryErrors.push(normalize_error(available.causes[0] ?? cause, {
          source: "desktop_session", operation: "retry_request" }))
        const attempt = next.attempt
        retries = attempt
        options.on_retry_waiting?.({ attempt, maximum: retryMaximum, waitMs: next.waitMs,
          failedTurnId: data.turn_id, originTurnId })
        // Wait AFTER this failure, never from Send creation or the first attempt.
        await delayRetry(next.waitMs)
        if (cancelIssued || cancelFinished) throw cause
        const result = await command("retry_request", {
          failed_turn_id: data.turn_id, origin_turn_id: originTurnId,
          attempt, maximum: retryMaximum,
        })
        if (!object(result.result) || !uint64(result.result.turn_id)
          || same(result.result.turn_id, data.turn_id))
          throw error("retry_request", "protocol_error", "Native retry did not allocate a new turn ID")
      }
    }
  }
  const cancel = async (onAllocated?: (commandId: bigint) => void) => {
    if (cancelIssued) return
    cancelIssued = true
    approvalAbort.abort()
    const id = commandId++
    cancelCommand = id
    // Allocate the same native identity used by cancel_started/finished.
    // The owner may display a pending row now, even if delivery or the
    // native event reader is delayed. UI failure must not abort Cancel.
    try { onAllocated?.(id) } catch { /* presentation is not command authority */ }
    try {
      const response = await invoke(session, "cancel_session", { runtime_id: runtimeId, command_id: id })
      if (!object(response) || !uint64(response.command_id) || !same(response.command_id, id)
        || response.submitted !== true)
        throw error("cancel_session", "protocol_error", "Session did not acknowledge cancellation")
    } catch (cause) {
      cancelError = cause
      signal()
      throw cause
    }
    signal()
  }
  const pause = async () => {
    if (!registered || completed || cancelIssued || pauseState !== "running")
      throw error("pause_session", "state_error", "Session cannot accept another Pause")
    pauseState = "pausing"
    const id = commandId++
    pauseCommand = id
    // A transport failure does not undo native control. Only the correlated
    // event or Session termination settles the pending state.
    const response = commandResult(await invoke(session, "pause_session", {
      runtime_id: runtimeId, command_id: id,
    }), "pause_session")
    if (!same(response.command_id, id) || !object(response.result) || response.result.changed !== true)
      throw error("pause_session", "protocol_error", "Native Session did not accept this pause")
  }
  const resume = async () => {
    if (!registered || completed || cancelIssued || pauseState !== "paused")
      throw error("resume_session", "state_error", "Session is not paused")
    pauseState = "resuming"
    const id = commandId++
    resumeCommand = id
    // Native may already have resumed even when its command reply is lost.
    const response = commandResult(await invoke(session, "resume_session", {
      runtime_id: runtimeId, command_id: id,
    }), "resume_session")
    if (!same(response.command_id, id) || !object(response.result) || response.result.changed !== true)
      throw error("resume_session", "protocol_error", "Native Session did not accept this resume")
  }
  const enqueueUserMessage = async (inputId: string, content: string): Promise<SessionInterventionReceipt> => {
    if (cancelIssued || cancelFinished || completed || !registered)
      throw error("enqueue_user_message", "state_error", "Session is not accepting intervention messages")
    if (typeof inputId !== "string" || !inputId || Buffer.byteLength(inputId) > 256 || inputId.includes("\0")
      || typeof content !== "string" || !content || Buffer.byteLength(content) > 65536 || content.includes("\0"))
      throw error("enqueue_user_message", "validation_error", "Invalid intervention ID or content")
    const response = await command("enqueue_user_message", { input_id: inputId, content })
    const value = response.result
    // command_finished itself confirms the native execution succeeded. Its
    // `state` is the *Session state* (e.g. "request"/"tools"), NOT a
    // completed/failed command status. Do not reject an accepted native
    // mailbox input just because its Session is still running.
    if (!object(value) || value.input_id !== inputId
      || (value.status !== "queued" && value.status !== "duplicate")
      || !uint64(value.queue_depth)
      || BigInt(value.queue_depth as number | bigint) > 128n)
      throw error("enqueue_user_message", "protocol_error", "Native intervention receipt is invalid", [
        { command_id: String(response.command_id), native_session_state: response.state,
          input_id: inputId, receipt: value ?? null },
      ])
    return { input_id: inputId, status: value.status, queue_depth: Number(value.queue_depth) }
  }
  const readEvents = async () => {
    try {
      for (;;) {
        const raw = await invoke(session, "stream_event", { runtime_id: runtimeId })
        if (raw === null) throw error("stream_event", "protocol_error",
          "Session runtime closed its event stream before close")
        const event = sessionEvent(await invoke(session, "parse_event", { raw }))
        if (event.source === "sessions_v2" && event.type === "user_message_request_accepted") {
          const proof = event.data
          if (!object(proof) || typeof proof.input_id !== "string" || !proof.input_id
            || !uint64(proof.turn_id) || same(proof.turn_id, 0n)
            || event.references.some(ref => ref.type === "input_id" && ref.value !== proof.input_id))
            throw error("user_message_request_accepted", "protocol_error", "Invalid native Request inclusion proof")
          if (!options.on_user_message_request_accepted)
            throw error("user_message_request_accepted", "configuration_error", "Backend inclusion-proof owner is missing")
          // This await is a deliberate, ordered durable handoff. No provider
          // delta from the newly accepted Request can overtake its user bubble.
          await options.on_user_message_request_accepted({ conversationId: owner, sendId,
            inputId: proof.input_id, turnId: proof.turn_id })
        }
        if (event.source === "sessions_v2" && event.type === "request_start"
          && object(event.data) && typeof event.data.loop_id === "string") {
          if (nativeLoopId !== null && nativeLoopId !== event.data.loop_id)
            throw error("request_start", "protocol_error", "Session loop identity changed")
          nativeLoopId = event.data.loop_id
        }
        if (event.source === "sessions_v2"
          && (event.type === "session_paused" || event.type === "session_resumed")) {
          const proof = event.data
          const expected = event.type === "session_paused" ? pauseCommand : resumeCommand
          if (expected === null || pauseCommand === null || !object(proof)
            || !uint64(proof.command_id) || !same(proof.command_id, expected)
            || !uint64(proof.pause_id) || !same(proof.pause_id, pauseCommand)
            || nativeLoopId === null || proof.loop_id !== nativeLoopId
            || event.type === "session_paused" && pauseState !== "pausing"
            || event.type === "session_resumed" && pauseState !== "resuming")
            throw error(event.type, "protocol_error", "Invalid native Session pause proof")
          pauseState = event.type === "session_paused" ? "paused" : "running"
          options.on_pause_state?.(pauseState)
        }
        // All events go through one ordered handoff; no UI projection/filter.
        buffer.push(event)
        if (cancelCommand !== null && event.source === "sessions_v2" && object(event.data)
          && uint64(event.data.command_id) && same(event.data.command_id, cancelCommand)) {
          if (event.type === "cancel_finished") cancelFinished = true
          if (event.type === "cancel_failed") cancelError = event.data.error ??
            error("cancel_session", "state_error", "Native Session cancellation failed")
        }
        // Status/command acknowledgements and text fragments cannot wake a
        // status query about themselves. Only native work-availability or
        // request termination changes require another request_status call.
        if (event.source === "sessions_v2" && (event.type === "tool_ready"
          || event.type === "request_finished" || event.type === "request_failed"
          || event.type === "cancel_finished" || event.type === "cancel_failed")) signal()
        const id = object(event.data) ? event.data.command_id : undefined
        if ((terminalCommand !== null || cancelCommand !== null) && event.source === "session_runtime"
          && event.type === "command_finished" && uint64(id)
          && (terminalCommand !== null && same(id, terminalCommand)
            || cancelCommand !== null && same(id, cancelCommand))) return
      }
    } catch (cause) {
      readerError = cause
      signal()
    }
  }
  let failure: unknown = null
  const cleanup: HHError[] = []
  try {
    // An opened runtime is not yet a registered Session. During its native
    // registration handshake, Stop must close the runtime rather than send
    // cancel_session against a Session identity which may not exist.
    const registering = command("register_session", { config })
    const preflightSignal = options.preflight_cancel_signal
    if (preflightSignal) {
      if (preflightSignal.aborted) throw error("send", "cancelled_before_native",
        "Send was cancelled before the native Session was registered")
      let onAbort: (() => void) | null = null
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(error("send", "cancelled_before_native",
          "Send was cancelled before the native Session was registered"))
        preflightSignal.addEventListener("abort", onAbort, { once: true })
      })
      try {
        await Promise.race([registering, aborted])
        if (preflightSignal.aborted) throw error("send", "cancelled_before_native",
          "Send was cancelled before the native Session was registered")
      } finally {
        if (onAbort) preflightSignal.removeEventListener("abort", onAbort)
      }
    } else await registering
    registered = true
    reader = readEvents()
    onControl?.({ conversationId: owner, cancel, pause, resume, enqueueUserMessage })
    for (;;) {
      if (readerError !== null) throw readerError
      if (cancelError !== null) throw cancelError
      if (cancelFinished) { completed = true; break }
      if (cancelIssued) { await waitForActivity(activity); continue }
      await command("declare_request")
      if (cancelIssued) continue
      await command("start_request")
      let version = activity
      let status = await statusWithRetry()
      for (;;) {
        if (readerError !== null) throw readerError
        if (cancelError !== null) throw cancelError
        if (cancelFinished) { completed = true; break }
        if (cancelIssued) { await waitForActivity(activity); continue }
        // The provider may emit several independent tool calls. Batch consecutive
        // ordinary calls in one native command, and return to the model only
        // after *all* calls of this response have yielded paired results.
        // Permission, extension, and computer management retain their sequential
        // consent/lifetime boundaries; no tool result causes an intermediate model call.
        if (status.model_finished && status.ready_tools?.length) {
          const ordinary: UInt64[] = []
          for (const entry of status.ready_tools) {
            if (!entry.ready || !object(entry.tool_call) || !object(entry.tool_call.function)) break
            const name = String(entry.tool_call.function.name)
            // TerminalRun must always pass through the sequential consent
            // gate: approve_tools would otherwise start an unsandboxed process
            // before the user can make an explicit decision.
            if (name === "ToolCatalog" || name === "Execute" || name === "TerminalRun") break
            if (name === "RequestWorkspaceAccess"
              || ["ExtensionDeploy", "ExtensionList", "ExtensionOpen",
                "LoadTool", "LoadMcp", "ListMcp", "SendMessage", "ListConversations"].includes(name)
              || name.startsWith("Computer")) break
            ordinary.push(entry.tool_index)
            if (ordinary.length === 64) break
          }
          // A single call keeps the existing resident tool-worker path.
          // Isolated batch workers are only useful for two or more calls.
          if (ordinary.length > 1) {
            version = activity
            status = requestStatus((await command("approve_tools", {
              turn_id: status.turn_id, tool_indices: ordinary,
            })).result)
            continue
          }
        }
        if ((status.model_finished || status.ready_tools === undefined) && status.next_tool?.ready) {
          const toolCall = status.next_tool.tool_call
          // Only the Session selects and authorizes the target name. For Host
          // extension operations, preserve its original provider call ID and
          // use the unchanged nested data as the native extension arguments.
          const routedName = object(toolCall) && object(toolCall.function)
            ? String(toolCall.function.name) : ""
          let routedArgs: unknown = null
          if (object(toolCall) && object(toolCall.function)) {
            try {
              const raw: unknown = typeof toolCall.function.arguments === "string"
                ? JSON.parse(toolCall.function.arguments || "{}") : toolCall.function.arguments
              routedArgs = raw
            } catch { routedArgs = null }
          }
          const rawExecuteCalls = routedName === "Execute" && object(routedArgs)
            && Array.isArray(routedArgs.calls) ? routedArgs.calls : []
          const seenExecuteIds = new Set<string>()
          const hasExecuteExtension = rawExecuteCalls.some((item: unknown) =>
            object(item) && typeof item.tool === "string"
            && ["ExtensionDeploy", "ExtensionList", "ExtensionOpen", "SendMessage", "ListConversations"].includes(item.tool))
          const validExecuteBatch = rawExecuteCalls.length > 0 && rawExecuteCalls.length <= 64
            && rawExecuteCalls.every((item: unknown) => {
              if (!object(item) || Object.keys(item).length !== 3
                || typeof item.id !== "string" || !item.id || seenExecuteIds.has(item.id)
                || typeof item.tool !== "string" || !item.tool
                || item.tool === "ToolCatalog" || item.tool === "Load" || item.tool === "Execute" || !object(item.data)
                || item.tool === "RequestWorkspaceAccess" && rawExecuteCalls.length !== 1
                || hasExecuteExtension && !["ExtensionDeploy", "ExtensionList", "ExtensionOpen", "SendMessage", "ListConversations"].includes(item.tool))
                return false
              seenExecuteIds.add(item.id)
              return true
            })
          // Extension management is a trusted Host operation. It must occur
          // while its REAL provider tool call is ready, never as an anonymous
          // renderer event or a retroactively inserted tool result.
          const nestedExtensions = validExecuteBatch
            ? rawExecuteCalls.flatMap((item: unknown) => object(item) && object(item.data)
              && typeof item.id === "string" && typeof item.tool === "string"
              && ["ExtensionDeploy", "ExtensionList", "ExtensionOpen", "SendMessage", "ListConversations"].includes(item.tool)
              ? [{ id: item.id, name: item.tool, args: item.data }] : [])
            : []
          const directExtension = ["ExtensionDeploy", "ExtensionList", "ExtensionOpen", "SendMessage", "ListConversations"].includes(routedName)
            ? [{ id: "", name: routedName, args: routedArgs }] : []
          const extensionResults: Array<{ id: string; value: unknown; error: HHError | null }> = []
          for (const extension of [...directExtension, ...nestedExtensions]) {
            if (!object(toolCall) || typeof toolCall.id !== "string") break
            const name = extension.name
            let value: unknown = null
            let issue: HHError | null = null
            try {
              const args = object(extension.args) ? extension.args : null
              if (args === null) throw error(name, "validation_error", "Extension tool requires JSON arguments")
              if (name === "ListConversations") {
                if (Object.keys(args).length) throw error(name, "validation_error", "ListConversations accepts no arguments")
                if (!options.list_conversations) throw error(name, "dependency_error", "Conversation listing is unavailable")
                value = await options.list_conversations()
              } else if (name === "SendMessage") {
                const one = typeof args.conversationId === "string"
                const many = Array.isArray(args.conversationIds)
                if (one === many || Object.keys(args).some(key => !["conversationId", "conversationIds", "text"].includes(key))
                  || typeof args.text !== "string" || !args.text.trim() || args.text.includes("\0")
                  || Buffer.byteLength(args.text, "utf8") > 65536)
                  throw error(name, "validation_error", "SendMessage requires text and exactly one of conversationId or conversationIds")
                const targets: unknown[] = many ? args.conversationIds as unknown[] : [args.conversationId]
                if (!targets.length || targets.length > 64 || new Set(targets).size !== targets.length
                  || targets.some(target => typeof target !== "string" || !target || target.includes("\0") || target.length > 160))
                  throw error(name, "validation_error", "SendMessage accepts 1..64 unique nonempty conversation IDs")
                if (!options.send_message) throw error(name, "dependency_error", "Conversation messaging is unavailable")
                const deliveries: Array<{ conversationId: string; value: unknown; error: HHError | null }> = []
                for (const target of targets) {
                  if (typeof target !== "string") continue // validated above; retain exact typed ID
                  const id = "tool-send:" + createHash("sha256").update(JSON.stringify([
                    owner, sendId, String(status.turn_id), String(status.next_tool.tool_index), toolCall.id, extension.id, target,
                  ])).digest("hex")
                  try {
                    const delivered = await options.send_message({ id, conversationId: target, text: args.text })
                    deliveries.push({ conversationId: target, value: delivered, error: null })
                  } catch (cause) {
                    if (!many) throw cause
                    deliveries.push({ conversationId: target, value: null,
                      error: normalize_error(cause, { source: "desktop_session", operation: name }) })
                  }
                }
                value = many ? { deliveries } : deliveries[0]?.value
              } else {
              if (Object.keys(args).some(key => !(
                name === "ExtensionDeploy" ? ["extensionId", "install"].includes(key)
                  : name === "ExtensionOpen" ? key === "extensionId" : false)))
                throw error(name, "validation_error", "Unexpected extension tool argument")
              const id = args.extensionId
              if (name !== "ExtensionList" && !extensionId(id))
                throw error(name, "validation_error", "Invalid extension identifier")
              if (name === "ExtensionDeploy" && typeof args.install !== "boolean")
                throw error(name, "validation_error", "ExtensionDeploy requires install: boolean")
              if (!options.extension_control)
                throw error(name, "dependency_error", "Desktop extension control is not available")
              if (name === "ExtensionDeploy") {
                const request = options.request_extension_deploy
                const allowed = request && await request({
                  requestId: `${owner}:${sendId}:${status.turn_id}:${status.next_tool.tool_index}${extension.id ? `:${extension.id}` : ""}`,
                  conversationId: owner, sendId, turnId: BigInt(status.turn_id),
                  toolIndex: BigInt(status.next_tool.tool_index), toolCallId: toolCall.id,
                  extensionId: id as string, install: args.install as boolean,
                  signal: approvalAbort.signal,
                })
                if (!allowed) value = { status: "denied", extensionId: id,
                  published: false, installed: false }
                else if (!cancelIssued && !approvalAbort.signal.aborted)
                  value = await options.extension_control({ method: "deploy",
                    conversationId: owner, extensionId: id as string,
                    install: args.install as boolean }, approvalAbort.signal)
              } else if (name === "ExtensionOpen") {
                value = await options.extension_control({ method: "open",
                  conversationId: owner, extensionId: id as string }, approvalAbort.signal)
              } else value = await options.extension_control({ method: "list",
                conversationId: owner }, approvalAbort.signal)
              }
            } catch (cause) {
              issue = normalize_error(cause, { source: "desktop_session", operation: name })
            }
            if (cancelIssued) break
            if (extension.id) extensionResults.push({ id: extension.id, value, error: issue })
            else await command("external_tool_result", {
              turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
              tool_call_id: toolCall.id, tool_name: name,
              result: { value, error: issue },
            })
          }
          if (nestedExtensions.length && !cancelIssued && object(toolCall)
            && typeof toolCall.id === "string")
            await command("external_tool_result", {
              turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
              tool_call_id: toolCall.id, tool_name: "Execute",
              result: { value: { results: extensionResults }, error: null },
            })
          const nestedAccess = validExecuteBatch && routedName === "Execute"
            ? rawExecuteCalls.flatMap((item: unknown, index: number) => object(item)
              && item.tool === "RequestWorkspaceAccess" && object(item.data)
              && object(toolCall) && typeof toolCall.id === "string"
              ? [{ args: item.data, callId: `${toolCall.id}/child/${index}` }] : [])
            : []
          const directAccess = routedName === "RequestWorkspaceAccess" && object(routedArgs)
            && object(toolCall) && typeof toolCall.id === "string"
            ? [{ args: routedArgs, callId: toolCall.id }] : []
          for (const [accessIndex, access] of [...directAccess, ...nestedAccess].entries()) {
            if (!object(toolCall) || typeof toolCall.id !== "string") break
            const toolArgs = access.args
            const mode = options.filesystem_mode ?? "workspace_rw_deny"
            const path = toolArgs === null ? null
              : await externalWorkspaceDirectory(toolArgs.path, options.workspace_path, normalize_error)
            if (path !== null && !cancelIssued && !approvalAbort.signal.aborted
              && (mode === "workspace_rw_auto" || mode === "workspace_rw_ask" || mode === "workspace_ro_ask")) {
              const requested = mode === "workspace_rw_auto" || !!options.request_workspace_access
                && typeof toolCall.id === "string" && !!toolCall.id
                && await options.request_workspace_access({
                  requestId: `${owner}:${sendId}:${status.turn_id}:${status.next_tool.tool_index}:${accessIndex}`,
                  conversationId: owner, sendId, turnId: BigInt(status.turn_id),
                  toolIndex: BigInt(status.next_tool.tool_index), toolCallId: access.callId,
                  path, ...(toolArgs && typeof toolArgs.reason === "string" && toolArgs.reason.trim()
                    ? { reason: toolArgs.reason.slice(0, 500) } : {}),
                  signal: approvalAbort.signal,
                })
              if (requested && !cancelIssued && !approvalAbort.signal.aborted) {
                // Grant is a native runtime command and intentionally has NO
                // turn/tool-index coupling. It affects only workers spawned
                // after this command returns, never previously executed tools.
                // A failed grant is a native/transport failure, not a denial.
                // Fail closed and preserve it through normal Session cleanup.
                await command("grant_sandbox_write", { path })
              }
            }
          }
          // A model-provided sandbox:false is only a request for consent. The
          // native Session binds each grant to this ready turn/tool identity.
          // No grant is sent for a refusal, missing Host callback or abort.
          const terminalRequests: Array<{ args: ObjectValue; childIndex?: number; childId?: string }> = []
          if (routedName === "TerminalRun" && object(routedArgs) && routedArgs.sandbox === false)
            terminalRequests.push({ args: routedArgs })
          if (routedName === "Execute" && validExecuteBatch) {
            rawExecuteCalls.forEach((item: unknown, childIndex: number) => {
              if (object(item) && item.tool === "TerminalRun" && object(item.data)
                && item.data.sandbox === false && typeof item.id === "string")
                terminalRequests.push({ args: item.data, childIndex, childId: item.id })
            })
          }
          const allowedChildren: number[] = []
          let directAllowed = false
          for (const terminal of terminalRequests) {
            if (cancelIssued || approvalAbort.signal.aborted) break
            if (!object(toolCall) || typeof toolCall.id !== "string") break
            const commands = terminal.args.commands
            if (!Array.isArray(commands) || !commands.length || commands.length > 32
              || !commands.every(command => typeof command === "string" && command.length > 0))
              continue // Native validation will return a paired error.
            const childSuffix = terminal.childIndex === undefined ? "direct" : String(terminal.childIndex)
            const allowed = !!options.request_terminal_unsandboxed && await options.request_terminal_unsandboxed({
              requestId: `${owner}:${sendId}:${status.turn_id}:${status.next_tool.tool_index}:terminal:${childSuffix}`,
              conversationId: owner, sendId, turnId: BigInt(status.turn_id),
              toolIndex: BigInt(status.next_tool.tool_index), toolCallId: toolCall.id,
              commands: commands as string[],
              ...(terminal.childIndex === undefined ? {} : {
                childIndex: terminal.childIndex, childId: terminal.childId,
              }),
              signal: approvalAbort.signal,
            })
            if (!allowed || cancelIssued || approvalAbort.signal.aborted) continue
            if (terminal.childIndex === undefined) directAllowed = true
            else allowedChildren.push(terminal.childIndex)
          }
          if (!cancelIssued && !approvalAbort.signal.aborted && (directAllowed || allowedChildren.length > 0)) {
            await command("grant_terminal_unsandboxed", {
              turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
              child_indices: routedName === "Execute" ? allowedChildren : [],
            })
          }
          if (cancelIssued) continue
          version = activity
          status = requestStatus((await command("approve_tool", {
            turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
          })).result)
          continue
        }
        if (status.model_finished && same(status.tools_seen, status.tools_completed)) {
          const result = await command("complete_request", { turn_id: status.turn_id })
          retries = 0
          originTurnId = null
          retryErrors.length = 0
          if (result.state === "finished") completed = true
          break
        }
        await waitForActivity(version)
        if (readerError !== null) throw readerError
        version = activity
        status = await statusWithRetry()
      }
      if (completed) break
    }
  } catch (cause) {
    if (cancelIssued) {
      while (true) {
        if (cancelFinished || cancelError !== null || readerError !== null) break
        await waitForActivity(activity)
      }
      failure = cancelError ?? readerError
      if (failure === null) completed = true
    } else failure = cause
  }
  finally {
    approvalAbort.abort()
    if (registered && !cancelFinished) {
      try { await command("close") }
      catch (cause) { cleanup.push(normalize_error(cause, {
        source: "desktop_session", operation: "close",
      })) }
    }
    if (reader !== null && terminalCommand !== null && cleanup.length === 0)
      await reader
    if (readerError !== null) cleanup.push(normalize_error(readerError, {
      source: "desktop_session", operation: "stream_event",
    }))
    if (failure === null && cleanup.length === 0) {
      try { await invoke(session, "release_persistent_runtime", { runtime_id: runtimeId }) }
      catch (cause) { cleanup.push(normalize_error(cause, {
        source: "desktop_session", operation: "release_persistent_runtime",
      })) }
    }
    if (failure !== null || cleanup.length > 0) {
      try { await invoke(session, "close_runtime", { runtime_id: runtimeId }) }
      catch (cause) { cleanup.push(normalize_error(cause, {
        source: "desktop_session", operation: "close_runtime",
      })) }
      if (reader !== null) await reader
    }
  }
  // Commands, the event reader and runtime cleanup can observe the same
  // process failure through separately deserialized plugin replies.
  // Other cleanup operations may independently return identical OS errors.
  const causes = [
    ...(failure === null ? [] : [normalize_error(failure, {
      source: "desktop_session", operation: "run_session",
    })]),
    ...cleanup,
  ].filter((cause, index, all) =>
    all.findIndex(previous => previous === cause || processExit(previous) && processExit(cause)
      && isDeepStrictEqual(previous, cause)) === index)
  if (causes.length === 1) throw causes[0]
  if (causes.length > 1) throw {
    source: "desktop_session", operation: "run_session", type: "dependency_error",
    message: "Session execution or cleanup failed", data: [{ conversation_id: owner }],
    causes,
  } satisfies HHError
}
