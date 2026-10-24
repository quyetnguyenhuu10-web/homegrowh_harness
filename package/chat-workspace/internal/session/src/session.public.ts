import { normalize_error } from "@hh/error-contract"
import { isDeepStrictEqual } from "node:util"
import type { HHError } from "@hh/error-contract"
import type {
  PluginHandle, PluginRegistry, SessionEvent, SessionEventBuffer, SessionOptions, SessionSend,
  SessionControl, SessionInterventionReceipt,
} from "./session.types.js"
import { checkAccess, error, validateInput } from "./session.validate.js"
import { bindCosEndpoint } from "./session.cos_endpoint.js"
import { createRuntimeState, type RuntimeState } from "./runtime_state.js"
import { externalWorkspaceDirectory } from "./session.workspace_access.js"

export { createRuntimeState } from "./runtime_state.js"
export type { RuntimeState } from "./runtime_state.js"
export { createTerminalDeltaInbox } from "./terminal_delta.public.js"
export type { TerminalDeltaHub, TerminalDeltaFrame, TerminalDeltaBatch } from "./terminal_delta.public.js"

export type {
  SessionOptions, SessionSend, SessionEvent, SessionEventBuffer,
  PluginRegistry, PluginHandle, AccessSelection, AccessLease, FilesystemMode, WorkspaceAccessRequest,
  ExtensionDeployRequest, ExtensionControlRequest,
  SessionControl, SessionInterventionReceipt,
} from "./session.types.js"

type ObjectValue = Record<string, unknown>
type UInt64 = number | bigint
type CommandResponse = { command_id: UInt64; state: string; result: unknown }
type RequestStatus = {
  turn_id: UInt64
  model_finished: boolean
  tools_seen: UInt64
  tools_completed: UInt64
  next_tool: { tool_index: UInt64; ready: boolean; tool_call?: unknown } | null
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
      && uint64(value.next_tool.tool_index) && typeof value.next_tool.ready === "boolean"))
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
  if (!options || !options.registry || typeof options.registry.resolve !== "function")
    throw error("create_session", "configuration_error", "An active Plugin Service registry is required")
  if (typeof options.acquire_access !== "function")
    throw error("create_session", "configuration_error", "Native repository access lease is required")
  if (options.filesystem_mode !== undefined && ![
    "workspace_rw_deny", "workspace_rw_ask", "workspace_rw_auto", "workspace_ro_ask",
  ].includes(options.filesystem_mode))
    throw error("create_session", "configuration_error", "Invalid filesystem mode")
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
  const active = new Set<string>()
  let userSequence = 0n
  const runtimeStates = options.runtime_states ?? new Map<string, RuntimeState>()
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
        // Resolve only when Send actually starts. Merely constructing a Host
        // facade must never connect to a plugin that is not ready yet.
        const [session, modelPlugin, database] = await Promise.all([
          resolvePlugin(options.registry, "session.runtime"),
          resolvePlugin(options.registry, "session.model"),
          resolvePlugin(options.registry, "database.events"),
        ])
        // Model and permission must be selected by THIS Send, not a mutable
        // global active-model setting shared by unrelated conversations.
        const models = options.model_override === undefined ? await invoke(modelPlugin, "list_models", {
          runtime_config_path: options.runtime_config_path,
        }) : [{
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

        // Restored from D:\homegrowth-harness: canonical model context belongs
        // to the normalized Conversation Store APIs, not renderer row RAM.
        // These DB calls happen BEFORE native Session starts. The active
        // provider/tool loop and render RAM never await storage acknowledgements.
        const databaseFile = await checkAccess(validated.repositoryFile, options.workspace_path, validated.access)
        const dbArgs = {
          directory: validated.directory,
          file: databaseFile,
          protocol_registry_path: options.protocol_registry_path,
        }
        const timestamp = BigInt(Date.now())
        userSequence = timestamp > userSequence ? timestamp : userSequence + 1n
        const appended = await invoke(database, "append", {
          ...dbArgs,
          event: {
            kind: "event", sequence: userSequence, timestamp_ms: timestamp,
            source: "host_desktop", level: 2, type: "user_message",
            references: [{ type: "conversation_id", value: owner }],
            data: { content: input.text, input_id: input.id,
              ...(input.images?.length ? { images: input.images } : {}),
              provider: model.provider, model_id: input.items.model_id },
          },
        })
        if (!object(appended) || !uint64(appended.row_position)
          || same(appended.row_position, 0n))
          throw error("append", "protocol_error", "Database did not append the user row")
        const checkpoint = await invoke(database, "materialize_normalized_history", dbArgs)
        if (!object(checkpoint) || !uint64(checkpoint.row_position)
          || !same(checkpoint.row_position, appended.row_position)
          || !Number.isSafeInteger(checkpoint.message_count))
          throw error("materialize_normalized_history", "protocol_error",
            "Canonical history checkpoint does not match the user Send")
        const history = await invoke(database, "read_normalized_history", dbArgs)
        if (!object(history) || !Array.isArray(history.messages)
          || history.messages.length !== checkpoint.message_count)
          throw error("read_normalized_history", "protocol_error",
            "Database returned an inconsistent canonical Session history")
        // The canonical history is DB-owned. The current user input is NOT:
        // Chat Workspace supplies it directly from the incoming UI request.
        const current = options.session_current
        if (!object(current) || !Array.isArray(current.messages)
          || current.messages.length !== 1 || !object(current.messages[0])
          || current.messages[0].role !== "user"
          || current.model_id !== input.items.model_id)
          throw error("session_current", "configuration_error",
            "Chat Workspace must supply the current user message for this Send")

        const config = await invoke(session, "build_session_config", {
          workspace_path: options.workspace_path,
          runtime_config_path: options.runtime_config_path,
          model_id: input.items.model_id,
          ...(options.model_override ? { model_override: options.model_override } : {}),
          history: history.messages,
          session_current: current,
          terminal_owner_id: owner,
          conversation_db_path: validated.directory,
        })
        if (!object(config) || !object(config.model) || typeof config.model.url !== "string"
          || !object(config.conversation) || !object(config.runtime))
          throw error("build_session_config", "protocol_error", "Session plugin returned invalid config")
        // build_session_config intentionally selects the model without editing
        // global settings.toml. The per-Send reasoning choice is local.
        const nativeConfig = {
          ...config,
          model: { ...config.model,
            url: bindCosEndpoint(config.model.url, input.items.model_id, owner),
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
            workspace_read_only: options.filesystem_mode === "workspace_ro_ask" },
        }
        // TUI holds an exclusive repo.json lock through the entire native
        // Session. The read in checkAccess is not sufficient by itself:
        // acquire/revalidate a Host-native lease before registering native.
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
          const runtimeState = runtimeStates.get(owner) ?? createRuntimeState()
          runtimeStates.set(owner, runtimeState)
          await runSession(session, owner, input.id, options, nativeConfig, buffer, runtimeState, onControl)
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
  config: ObjectValue, buffer: SessionEventBuffer, runtimeState: RuntimeState,
  onControl?: (control: SessionControl) => void): Promise<void> {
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
  const pendingTodos = new Set<string>()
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
        // Live successful tool results update domain RAM, before UI handoff.
        // The next snapshot waits for this handoff, not for transcript replay.
        if (event.source === "sessions_v2" && event.type === "tool_result" && object(event.data)
          && typeof event.data.call_id === "string" && pendingTodos.has(event.data.call_id)) {
          runtimeState.acceptTodoResult(event.data.result)
          pendingTodos.delete(event.data.call_id)
          signal()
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
    await command("register_session", { config })
    registered = true
    reader = readEvents()
    onControl?.({ conversationId: owner, cancel, enqueueUserMessage })
    for (;;) {
      if (readerError !== null) throw readerError
      if (cancelError !== null) throw cancelError
      if (cancelFinished) { completed = true; break }
      if (cancelIssued) { await waitForActivity(activity); continue }
      runtimeState.updateTerminals((await command("runtime_terminals")).result)
      if (cancelIssued) continue
      const snapshot = runtimeState.snapshot(performance.now())
      await command("set_runtime_context", { runtime_context: snapshot.text })
      if (cancelIssued) continue
      await command("declare_request")
      if (cancelIssued) continue
      await command("start_request")
      snapshot.commit(performance.now())
      let version = activity
      let status = requestStatus((await command("request_status")).result)
      for (;;) {
        if (readerError !== null) throw readerError
        if (cancelError !== null) throw cancelError
        if (cancelFinished) { completed = true; break }
        if (cancelIssued) { await waitForActivity(activity); continue }
        if (status.next_tool?.ready) {
          const toolCall = status.next_tool.tool_call
          // Extension management is a trusted Host operation. It must occur
          // while its REAL provider tool call is ready, never as an anonymous
          // renderer event or a retroactively inserted tool result.
          if (object(toolCall) && object(toolCall.function)
            && typeof toolCall.id === "string"
            && ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"].includes(String(toolCall.function.name))) {
            const name = String(toolCall.function.name)
            let value: unknown = null
            let issue: HHError | null = null
            try {
              const raw: unknown = typeof toolCall.function.arguments === "string"
                ? JSON.parse(toolCall.function.arguments || "{}") : toolCall.function.arguments
              const args = object(raw) ? raw : null
              if (args === null) throw error(name, "validation_error", "Extension tool requires JSON arguments")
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
                  requestId: `${owner}:${sendId}:${status.turn_id}:${status.next_tool.tool_index}`,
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
            } catch (cause) {
              issue = normalize_error(cause, { source: "desktop_session", operation: name })
            }
            if (cancelIssued) continue
            await command("external_tool_result", {
              turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
              tool_call_id: toolCall.id, tool_name: name,
              result: { value, error: issue },
            })
          }
          if (object(toolCall) && object(toolCall.function)
            && toolCall.function.name === "RequestWorkspaceAccess") {
            let args: unknown
            try {
              args = typeof toolCall.function.arguments === "string"
                ? JSON.parse(toolCall.function.arguments) : toolCall.function.arguments
            } catch { args = null }
            const toolArgs = object(args) ? args : null
            const mode = options.filesystem_mode ?? "workspace_rw_deny"
            const path = toolArgs === null ? null
              : await externalWorkspaceDirectory(toolArgs.path, options.workspace_path)
            if (path !== null && !cancelIssued && !approvalAbort.signal.aborted
              && (mode === "workspace_rw_auto" || mode === "workspace_rw_ask" || mode === "workspace_ro_ask")) {
              const requested = mode === "workspace_rw_auto" || !!options.request_workspace_access
                && typeof toolCall.id === "string" && !!toolCall.id
                && await options.request_workspace_access({
                  requestId: `${owner}:${sendId}:${status.turn_id}:${status.next_tool.tool_index}`,
                  conversationId: owner, sendId, turnId: BigInt(status.turn_id),
                  toolIndex: BigInt(status.next_tool.tool_index), toolCallId: toolCall.id,
                  path, ...(toolArgs && typeof toolArgs.reason === "string" && toolArgs.reason.trim()
                    ? { reason: toolArgs.reason.slice(0, 500) } : {}),
                  signal: approvalAbort.signal,
                })
              if (requested && !cancelIssued && !approvalAbort.signal.aborted) {
                // Grant is a native runtime command and intentionally has NO
                // turn/tool-index coupling. It affects only workers spawned
                // after this command returns, never previously executed tools.
                try { await command("grant_sandbox_write", { path }) }
                catch { /* Native builtin tool will report denied without a grant. */ }
              }
            }
          }
          if (cancelIssued) continue
          const todoId = object(toolCall) && object(toolCall.function)
            && toolCall.function.name === "todowrite" && typeof toolCall.id === "string"
            ? toolCall.id : null
          if (todoId !== null) pendingTodos.add(todoId)
          version = activity
          status = requestStatus((await command("approve_tool", {
            turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
          })).result)
          // Native emits the full result before acknowledging approval, but the
          // async event reader may lag behind that acknowledgement.
          while (todoId !== null && pendingTodos.has(todoId) && !cancelIssued) {
            if (readerError !== null) throw readerError
            await waitForActivity(activity)
          }
          continue
        }
        if (status.model_finished && same(status.tools_seen, status.tools_completed)) {
          const result = await command("complete_request", { turn_id: status.turn_id })
          if (result.state === "finished") completed = true
          break
        }
        await waitForActivity(version)
        if (readerError !== null) throw readerError
        version = activity
        status = requestStatus((await command("request_status")).result)
      }
      if (completed) break
    }
  } catch (cause) {
    if (cancelIssued) {
      while (!cancelFinished && cancelError === null && readerError === null)
        await waitForActivity(activity)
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
