import { normalize_error } from "@hh/error-contract"
import type { HHError } from "@hh/error-contract"
import type {
  PluginHandle, PluginRegistry, SessionEvent, SessionEventBuffer, SessionOptions, SessionSend,
} from "./session.types.js"
import { checkAccess, error, validateInput } from "./session.validate.js"

export { createTerminalDeltaInbox } from "./terminal_delta.public.js"
export type { TerminalDeltaHub, TerminalDeltaFrame, TerminalDeltaBatch } from "./terminal_delta.public.js"

export type {
  SessionOptions, SessionSend, SessionEvent, SessionEventBuffer,
  PluginRegistry, PluginHandle, AccessSelection, AccessLease,
} from "./session.types.js"

type ObjectValue = Record<string, unknown>
type UInt64 = number | bigint
type CommandResponse = { command_id: UInt64; state: string; result: unknown }
type RequestStatus = {
  turn_id: UInt64
  model_finished: boolean
  tools_seen: UInt64
  tools_completed: UInt64
  next_tool: { tool_index: UInt64; ready: boolean } | null
}

const object = (value: unknown): value is ObjectValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const uint64 = (value: unknown): value is UInt64 =>
  typeof value === "bigint" ? value >= 0n
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const same = (left: UInt64, right: UInt64): boolean => BigInt(left) === BigInt(right)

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
  if (options.terminal_delta !== undefined
    && (typeof options.terminal_delta.endpoint !== "string" || !options.terminal_delta.endpoint
      || typeof options.terminal_delta.address !== "string" || !options.terminal_delta.address
      || Buffer.byteLength(options.terminal_delta.address) > 128))
    throw error("create_session", "configuration_error", "Invalid shared terminal delta Message Hub route")
  const active = new Set<string>()
  let userSequence = 0n

  return {
    async send(input: SessionSend, buffer: SessionEventBuffer): Promise<void> {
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
        const models = await invoke(modelPlugin, "list_models", {
          runtime_config_path: options.runtime_config_path,
        })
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

        await checkAccess(validated.repositoryFile, options.workspace_path, validated.access)
        const dbArgs = {
          directory: validated.directory,
          file: validated.file,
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
        const [history, current] = await Promise.all([
          invoke(database, "read_normalized_history", dbArgs),
          invoke(database, "get_session_current", dbArgs),
        ])
        if (!object(history) || !Array.isArray(history.messages)
          || history.messages.length !== checkpoint.message_count
          || !object(current) || !Array.isArray(current.messages))
          throw error("read_normalized_history", "protocol_error",
            "Database returned an inconsistent canonical Session history")

        const config = await invoke(session, "build_session_config", {
          workspace_path: options.workspace_path,
          runtime_config_path: options.runtime_config_path,
          model_id: input.items.model_id,
          history: history.messages,
          session_current: current,
          terminal_owner_id: owner,
          conversation_db_path: validated.directory,
        })
        if (!object(config) || !object(config.model)
          || !object(config.conversation) || !object(config.runtime))
          throw error("build_session_config", "protocol_error", "Session plugin returned invalid config")
        // build_session_config intentionally selects the model without editing
        // global settings.toml. The per-Send reasoning choice is local.
        const nativeConfig = {
          ...config,
          model: { ...config.model,
            ...(input.items.reasoning_effort === undefined
              ? {} : { reasoning_effort: input.items.reasoning_effort }) },
          conversation: { ...config.conversation, terminal_owner_id: owner,
            conversation_id: owner,
            ...(options.terminal_delta === undefined ? {} : {
              terminal_delta_endpoint: options.terminal_delta.endpoint,
              terminal_delta_address: options.terminal_delta.address,
            }),
            conversation_db_path: validated.directory,
            ...(options.context_prompt === undefined ? {}
              : { context_prompt: options.context_prompt }) },
          runtime: { ...config.runtime, network_access: validated.access.network_access },
        }
        // TUI holds an exclusive repo.json lock through the entire native
        // Session. The read in checkAccess is not sufficient by itself:
        // acquire/revalidate a Host-native lease before registering native.
        const lease = await options.acquire_access({
          repository_file: validated.repositoryFile,
          runtime_config_path: options.runtime_config_path,
          selected_access: validated.access,
        })
        let failed: unknown = null
        try {
          if (!lease || typeof lease.close !== "function"
            || lease.network_access !== validated.access.network_access)
            throw error("acquire_access", "permission_denied",
              "Repository lock did not confirm the selected network permission")
          await runSession(session, owner, options.runtime_config_path, nativeConfig, buffer)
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
async function runSession(session: PluginHandle, owner: string, runtimePath: string,
  config: ObjectValue, buffer: SessionEventBuffer): Promise<void> {
  const opened = await invoke(session, "open_persistent_runtime", {
    settings_path: runtimePath, terminal_owner_id: owner,
  })
  if (!object(opened) || !uint64(opened.runtime_id) || same(opened.runtime_id, 0n)
    || !uint64(opened.next_command_id) || same(opened.next_command_id, 0n))
    throw error("open_persistent_runtime", "protocol_error", "Runtime lease response is invalid")
  const runtimeId = opened.runtime_id
  let commandId = BigInt(opened.next_command_id)
  let completed = false
  let registered = false
  let terminalCommand: bigint | null = null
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
  const readEvents = async () => {
    try {
      for (;;) {
        const raw = await invoke(session, "stream_event", { runtime_id: runtimeId })
        if (raw === null) throw error("stream_event", "protocol_error",
          "Session runtime closed its event stream before close")
        const event = sessionEvent(await invoke(session, "parse_event", { raw }))
        // All events go through one ordered handoff; no UI projection/filter.
        buffer.push(event)
        // Status/command acknowledgements and text fragments cannot wake a
        // status query about themselves. Only native work-availability or
        // request termination changes require another request_status call.
        if (event.source === "sessions_v2" && (event.type === "tool_ready"
          || event.type === "request_finished" || event.type === "request_failed"
          || event.type === "cancel_finished" || event.type === "cancel_failed")) signal()
        const id = object(event.data) ? event.data.command_id : undefined
        if (terminalCommand !== null && event.source === "session_runtime"
          && event.type === "command_finished" && uint64(id)
          && same(id, terminalCommand)) return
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
    for (;;) {
      if (readerError !== null) throw readerError
      await command("declare_request")
      await command("start_request")
      let version = activity
      let status = requestStatus((await command("request_status")).result)
      for (;;) {
        if (readerError !== null) throw readerError
        if (status.next_tool?.ready) {
          version = activity
          status = requestStatus((await command("approve_tool", {
            turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
          })).result)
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
  } catch (cause) { failure = cause }
  finally {
    if (registered) {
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
  if (failure !== null && cleanup.length === 0) throw failure
  if (failure !== null || cleanup.length) throw {
    source: "desktop_session", operation: "run_session", type: "dependency_error",
    message: "Session execution or cleanup failed", data: [{ conversation_id: owner }],
    causes: [
      ...(failure === null ? [] : [normalize_error(failure, {
        source: "desktop_session", operation: "run_session",
      })]),
      ...cleanup,
    ],
  } satisfies HHError
}
