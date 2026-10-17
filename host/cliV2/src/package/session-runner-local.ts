import { normalize_error, type HHError } from "../../../../package/error_contract/error.mjs"
import type { PreparedSessionConfig } from "../lib/session-config-api.js"
import { createRemotePluginRegistry, type RemotePluginRegistry, type RemotePluginHandle } from "../lib/plugin-hub-client.js"
import type { HubChannel } from "./hub-channel.js"
import { createVendorIdleWatchdog, type VendorIdleWatchdog } from "./vendor-idle-watchdog.js"
import { acquireNetworkAccess } from "./session-access-lease.js"

export type UInt64 = number | bigint
export type SessionEventReference = { type: string; value: string }
export type SessionEvent = {
  sequence: UInt64
  timestamp_ms: UInt64
  source: string
  level: number
  type: string
  references: SessionEventReference[]
  data: unknown
}
export type SessionEventBuffer = { push(...events: SessionEvent[]): number }
export type SessionRunControl = { cancel(): Promise<void> }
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

const SESSION_CAPABILITY = "session.runtime"
let pluginPromise: Promise<RemotePluginHandle> | null = null
let registryPromise: Promise<RemotePluginRegistry> | null = null
/** Session orchestration never loads plugins; the plugin service is its owner. */
export function configureSessionRunnerPluginHub(hub: HubChannel): void {
  if (pluginPromise !== null) throw {
    source: "host_session_worker", operation: "configure_plugin_hub",
    type: "state_error", message: "Cannot change plugin Hub during an active Session",
    data: [], causes: [],
  } satisfies HHError
  registryPromise = createRemotePluginRegistry(hub)
}
async function sessionPlugin(): Promise<RemotePluginHandle> {
  pluginPromise ??= (async () => {
    if (registryPromise === null) throw {
      source: "host_session_worker", operation: "session_plugin",
      type: "configuration_error", message: "Session Plugin Hub is not configured",
      data: [], causes: [],
    } satisfies HHError
    const loaded = await (await registryPromise).resolve(SESSION_CAPABILITY)
    if (loaded.error) throw loaded.error
    return loaded.value
  })()
  return pluginPromise
}
export async function prepareSessionRunnerLocal(): Promise<void> { await sessionPlugin() }

function error(operation: string, type: string, message: string): HHError {
  return { source: "cli_v2", operation, type, message, data: [], causes: [] }
}
async function value<T>(result: Awaited<ReturnType<RemotePluginHandle["invoke"]>>): Promise<T> {
  if (result.error) throw result.error
  return result.value as T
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
  exposeControl?: (control: SessionRunControl) => void,
  reportFailure?: (cause: unknown) => void,
): Promise<void> {
  const session = await sessionPlugin()
  const owner = config.conversation.terminal_owner_id
  const runtimePath = config.runtime.runtime_path
  const opened = await value<{ runtime_id: bigint; next_command_id: bigint }>(
    await session.invoke("open_persistent_runtime", {
      settings_path: runtimePath, terminal_owner_id: owner,
    }),
  )
  const runtimeId = opened.runtime_id
  let commandId = BigInt(opened.next_command_id)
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
      throw error(name, "cancelled", "Session command blocked during Cancel")
    const id = commandId++
    if (name === "close") terminalCommandId = id
    return value<CommandResult>(await session.invoke(name, {
      runtime_id: runtimeId, command_id: id, ...input,
    }))
  }

  const consumeRuntimeEvents = async () => {
    try {
      for (;;) {
        const raw = await value<unknown | null>(await session.invoke("stream_event", {
          runtime_id: runtimeId,
        }))
        if (raw === null) throw error("stream_event", "protocol_error",
          "Resident Session V2 runtime closed before the Session's terminal event")
        const event = await value<SessionEvent>(await session.invoke("parse_event", { raw }))
        if (event.source === "session_runtime" && event.type === "ready") continue
        vendorWatchdog?.observe(event)
        buffer.push(event)
        if (isCancel(event) && cancelId !== null) {
          const data = event.data as { command_id?: UInt64; error?: unknown } | null
          if (data?.command_id !== undefined && same(data.command_id, cancelId)
              && event.type !== "cancel_started") {
            cancelDone = event
          }
        }
        if (controlEvent(event) || isCancel(event) ||
          event.source === "session_runtime" && event.type === "command_failed") signal()

        // The only safe end-of-Send boundaries. Runtime and its terminal
        // processes must remain alive for the next Send.
        if (event.source === "session_runtime" && event.type === "command_finished") {
          const data = event.data as { command_id?: UInt64 } | null
          if (data?.command_id !== undefined &&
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
        await value(await session.invoke("cancel_session", {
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
      const data = cancelDone.data as { error?: unknown } | null
      throw data?.error ?? error("cancel_session", "state_error", "Native cancellation failed")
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
  })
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
      let status = (await command("request_status")).result as RequestStatus
      for (;;) {
        if (await cancelled()) break
        if (status.next_tool?.ready) {
          version = activityVersion
          status = (await command("approve_tool", {
            turn_id: status.turn_id, tool_index: status.next_tool.tool_index,
          })).result as RequestStatus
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
        status = (await command("request_status")).result as RequestStatus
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
        await value(await session.invoke("release_persistent_runtime", { runtime_id: runtimeId }))
      } catch (releaseError) { rememberCleanup(releaseError) }
    }
    if (failed !== null || !sessionClosed) {
      // A broken Session/transport may not be reused. Terminate its owner
      // explicitly instead of releasing an inconsistent registry lease.
      try {
        await value(await session.invoke("close_runtime", { runtime_id: runtimeId }))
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
): Promise<void> {
  // Host has persisted the ChatInput selection into repo.json before Send.
  // Take the same native file lock as V1 and freeze the selected value for
  // this Session. The lock remains owned until Session close/cancel.
  let reported = false
  const report = (cause: unknown) => {
    if (reported) return
    reported = true
    onFailure?.(cause)
  }
  let lease: Awaited<ReturnType<typeof acquireNetworkAccess>>
  try { lease = await acquireNetworkAccess(config.repo_json_path, config.runtime.runtime_path) }
  catch (cause) { report(cause); throw cause }
  let failed: unknown = null
  try { await runLeasedSession(config, buffer, lease.network_access, exposeControl, report) }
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
