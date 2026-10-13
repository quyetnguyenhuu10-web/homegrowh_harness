import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

import { PluginRegistry, type HHError, type PluginHandle } from "@hh/plugin-loader"
import type { PreparedSessionConfig } from "../lib/session-config-api.js"
import { lockFile, isFileLockContention, type LockedFile } from "../lib/file-lock-api.js"

export type UInt64 = number | bigint

export type SessionEventReference = {
  type: string
  value: string
}

/**
 * The stable EventPort payload produced by the C++ session layer after the
 * session-api wire parser has converted references to objects.
 *
 * C++ source fields:
 *   sequence, timestamp, package, level, type, references, data
 * `package` is exposed by session-api as `source` and timestamp as
 * `timestamp_ms`.
 */
export type SessionEvent = {
  sequence: UInt64
  timestamp_ms: UInt64
  source: string
  level: number
  type: string
  references: SessionEventReference[]
  data: unknown
}

/** Event sink. The runner only appends; the caller owns delivery/storage. */
export type SessionEventBuffer = {
  push(...events: SessionEvent[]): number
}

type CommandResult = {
  command_id: UInt64
  state: string
  result: unknown
}

type RequestStatus = {
  turn_id: UInt64
  model_finished: boolean
  tools_seen: UInt64
  tools_completed: UInt64
  next_tool: {
    tool_index: UInt64
    tool_call: unknown
    ready: boolean
  } | null
  context_usage: UInt64
  context_limit: UInt64
  checkpoint_exact: boolean
}

const SESSION_MANIFEST = resolve(
  import.meta.dir,
  "../../../../plugins/session-api/plugin.json",
)
const ACCESS_LIST = resolve(
  import.meta.dir,
  "../../../../configs/list_access.toml",
)

type AccessOption = {
  id: string
  filesystem_access: "read_only" | "read_write"
  network_access: "none" | "internet_client"
}

type AccessLease = AccessOption & {
  file: LockedFile
}

function runnerError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
  return {
    source: "cli_session_runner",
    operation,
    type,
    message,
    data,
    causes: [],
  }
}

function objectValue(value: unknown, operation: string, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw runnerError(operation, "configuration_error", `${field} must be an object`, [{ field }])
  }
  return value as Record<string, unknown>
}

async function readAccessOptions(): Promise<Map<string, AccessOption>> {
  const parsed = Bun.TOML.parse(await readFile(ACCESS_LIST, "utf8")) as Record<string, unknown>
  if (!Array.isArray(parsed.access) || parsed.access.length === 0) {
    throw runnerError("acquire_access", "configuration_error", "list_access.toml must contain access entries")
  }

  const options = new Map<string, AccessOption>()
  for (const [index, raw] of parsed.access.entries()) {
    const item = objectValue(raw, "acquire_access", `access[${index}]`)
    if (typeof item.id !== "string" || item.id.length === 0) {
      throw runnerError("acquire_access", "configuration_error", `access[${index}].id must be a non-empty string`)
    }
    if (item.filesystem_access !== "read_only" && item.filesystem_access !== "read_write") {
      throw runnerError("acquire_access", "configuration_error", `access[${index}].filesystem_access is invalid`)
    }
    if (item.network_access !== "none" && item.network_access !== "internet_client") {
      throw runnerError("acquire_access", "configuration_error", `access[${index}].network_access is invalid`)
    }
    options.set(item.id, {
      id: item.id,
      filesystem_access: item.filesystem_access,
      network_access: item.network_access,
    })
  }
  return options
}

async function readRepo(file: LockedFile): Promise<Record<string, unknown>> {
  const parsed = JSON.parse(await file.read()) as unknown
  return objectValue(parsed, "acquire_access", "repo.json")
}

async function repoIsPending(path: string): Promise<boolean> {
  // Observe without acquiring a writer lock: the current owner allows reads.
  // A concurrent in-place write can briefly expose incomplete JSON; the
  // authoritative validation always happens again under the native lock.
  const source = await readFile(path, "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(source) as unknown
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return false
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false
  const repository = (parsed as Record<string, unknown>).repository
  return typeof repository === "object" && repository !== null && !Array.isArray(repository)
    && (repository as Record<string, unknown>).access === "pending"
}

async function writeRepo(file: LockedFile, root: Record<string, unknown>): Promise<void> {
  await file.write(`${JSON.stringify(root, null, 2)}\n`)
}

export async function acquireAccess(repoJsonPath: string): Promise<AccessLease> {
  const options = await readAccessOptions()

  for (;;) {
    // Do not contend for the writer lock while its owner reports pending.
    // Await without a timeout until the state returns to a configured access.
    if (await repoIsPending(repoJsonPath)) {
      await Bun.sleep(25)
      continue
    }

    let file: LockedFile
    try { file = await lockFile(repoJsonPath) }
    catch (error) {
      if (!isFileLockContention(error)) throw error
      await Bun.sleep(25)
      continue
    }
    try {
      // Another process may have changed the state between reading and
      // acquiring: re-read and validate with the exclusive write handle.
      const root = await readRepo(file)
      const repository = objectValue(root.repository, "acquire_access", "repo.json.repository")
      const access = repository.access

      if (access === "pending") {
        await file.close()
        await Bun.sleep(25)
        continue
      }

      if (typeof access !== "string") {
        throw runnerError("acquire_access", "state_error", "repo.json repository access is invalid", [
          { path: repoJsonPath, access: access ?? null },
        ])
      }

      const selected = options.get(access)
      if (selected === undefined) {
        throw runnerError("acquire_access", "state_error", "repo.json repository access is not configured", [
          { path: repoJsonPath, access },
        ])
      }

      repository.access = "pending"
      root.repository = repository
      await writeRepo(file, root)
      return { ...selected, file }
    } catch (error) {
      await file.close().catch(() => {})
      throw error
    }
  }
}

export async function restoreAccess(lease: AccessLease): Promise<void> {
  // RAII close restores the pre-pending snapshot before releasing the lock.
  await lease.file.close()
}

function fail(error: HHError): never {
  throw error
}

let sessionPluginPromise: Promise<PluginHandle> | null = null

async function sessionPlugin(): Promise<PluginHandle> {
  if (sessionPluginPromise === null) {
    sessionPluginPromise = (async () => {
      const registry = new PluginRegistry()
      const loaded = await registry.load(SESSION_MANIFEST)
      if (loaded.error !== null) fail(loaded.error)
      return loaded.value
    })()
  }
  return sessionPluginPromise
}

export async function prepareSessionRunnerLocal(): Promise<void> {
  await sessionPlugin()
}

export type SessionRunControl = { cancel(): Promise<void> }

async function value<T>(
  result: Awaited<ReturnType<PluginHandle["call"]>>,
): Promise<T> {
  if (result.error !== null) return fail(result.error)

  const pluginResult = result.value as {
    value: T | null
    error: HHError | null
  }
  if (pluginResult.error !== null) return fail(pluginResult.error)
  return pluginResult.value as T
}

function sameUInt64(left: UInt64, right: UInt64): boolean {
  return BigInt(left) === BigInt(right)
}

function requestStatus(value: unknown): RequestStatus {
  return value as RequestStatus
}

function isControlWakeEvent(event: SessionEvent): boolean {
  if (event.source !== "sessions") return false
  return event.type === "tool_ready"
    || event.type === "request_finished"
    || event.type === "request_failed"
    || event.type === "failed"
}

function isWorkspaceAccessReady(event: SessionEvent): boolean {
  return event.source === "sessions" && event.type === "workspace_access_ready"
}

/**
 * Runs one complete Session turn against the real provider.
 *
 * - starts the session runtime
 * - runs every provider request required by the tool loop
 * - automatically approves the authoritative next ready tool
 * - continuously appends every C++ EventPort event to `buffer`
 * - returns only after the Session reaches `finished`
 *
 * `buffer` is owned by the caller and is mutated in place.
 */
export async function runSessionModelLocal(
  config: PreparedSessionConfig,
  buffer: SessionEventBuffer,
  applyAccess = true,
  exposeControl?: (control: SessionRunControl) => void,
): Promise<void> {
  const lease = await acquireAccess(config.repo_json_path)
  let accessRestored = false

  const restore = async () => {
    if (accessRestored) return
    await restoreAccess(lease)
    accessRestored = true
  }

  const { repo_json_path: _repoJsonPath, ...nativeConfig } = config
  const sessionConfig = {
    ...nativeConfig,
    runtime: {
      ...nativeConfig.runtime,
      filesystem_access: lease.filesystem_access,
      network_access: lease.network_access,
    },
  }

  try {
    const session = await sessionPlugin()

    const opened = await value<{ runtime_id: bigint }>(
      await session.call("open_runtime", config.runtime.settings_path),
    )
    const runtimeId = opened.runtime_id

    let commandId = 1n
    let registered = false
    let forwardEvents = false
    let activityVersion = 0
    let wake: (() => void) | null = null
    let pumpError: unknown = null
    let cancelSubmission: Promise<void> | null = null
    let cancelId: bigint | null = null
    let finishCancel: ((event: SessionEvent) => void) | null = null
    let cancelTerminal: Promise<SessionEvent> | null = null

    const signalActivity = () => {
      activityVersion += 1
      const current = wake
      wake = null
      current?.()
    }

    const waitForActivity = async (version: number): Promise<void> => {
      if (activityVersion !== version) return
      await new Promise<void>((done) => {
        if (activityVersion !== version) {
          done()
          return
        }
        wake = done
      })
    }

    let cancelRequested = false
    const command = async (
      name: string,
      ...args: unknown[]
    ): Promise<CommandResult> => {
      // Cancel is a terminal command: the native runtime destroys its Session
      // before emitting cancel_finished. Never enqueue a later request_status,
      // approve_tool, etc. behind it (even if the turn loop just woke up).
      // The outer loop awaits cancelled() and handles the terminal event.
      if (cancelRequested && name !== "close") {
        throw runnerError(name, "cancelled", "Session command blocked during Cancel")
      }
      return value<CommandResult>(
        await session.call(name, runtimeId, commandId++, ...args),
      )
    }

    const completeCancel = (event: SessionEvent) => {
      finishCancel?.(event)
      finishCancel = null
    }

    const eventPump = (async () => {
      try {
        for (;;) {
          const raw = await value<unknown | null>(
            await session.call("stream_event", runtimeId),
          )
          if (raw === null) {
            if (finishCancel !== null) throw {
              source: "host_cli", operation: "cancel", type: "protocol_error",
              message: "Session event stream closed before the Cancel result",
              data: [{ runtime_id: runtimeId, command_id: cancelId }], causes: [],
            } satisfies HHError
            return
          }

          const event = await value<SessionEvent>(
            await session.call("parse_event", raw),
          )

          const isCancel = event.source === "sessions"
            && (event.type === "cancel_started" || event.type === "cancel_finished" || event.type === "cancel_failed")
          if (isCancel) {
            buffer.push(event)
            const data = event.data
            if (event.type !== "cancel_started" && cancelId !== null
              && typeof data === "object" && data !== null && "command_id" in data
              && (typeof data.command_id === "bigint" || typeof data.command_id === "number")
              && sameUInt64(data.command_id, cancelId)) {
              completeCancel(event)
            }
            signalActivity()
            continue
          }

          if (!forwardEvents) {
            if (isWorkspaceAccessReady(event)) {
              await restore()
              forwardEvents = true
            }
            continue
          }

          buffer.push(event)
          if (isControlWakeEvent(event)) signalActivity()
        }
      } catch (error) {
        pumpError = error
        signalActivity()
        throw error
      }
    })()

    // This control sends the existing plugin API immediately, independently
    // of the turn loop and its outstanding approve_tool/provider command.
    const control: SessionRunControl = { cancel: () => {
      if (cancelSubmission !== null) return cancelSubmission
      cancelRequested = true
      cancelId = commandId++
      cancelTerminal = new Promise<SessionEvent>((complete) => { finishCancel = complete })
      cancelSubmission = (async () => {
        try {
          await value(await session.call("cancel_session", runtimeId, cancelId))
        } catch (error) {
          finishCancel = null
          cancelTerminal = null
          // Cancellation is terminal even if submission fails: do not reopen
          // request_status/approve_tool against a runtime that may have begun
          // teardown. Preserve the failed promise for the loop to propagate.
          throw error
        } finally {
          signalActivity()
        }
      })()
      return cancelSubmission
    } }

    const cancelled = async (): Promise<boolean> => {
      if (cancelSubmission === null) return false
      await cancelSubmission
      if (cancelTerminal === null) return false
      // Keep draining the same event stream until real Session cleanup ends.
      // Pump failure wakes this wait, so a lost terminal event cannot hang it.
      for (;;) {
        if (finishCancel === null) break
        const version = activityVersion
        if (pumpError !== null) throw pumpError
        await waitForActivity(version)
      }
      if (pumpError !== null) throw pumpError
      const event = await cancelTerminal
      if (event.type === "cancel_failed") {
        const data = event.data
        if (typeof data === "object" && data !== null && "error" in data) throw data.error
      }
      registered = false
      return true
    }

    try {
      await command("register_session", sessionConfig, applyAccess)
      registered = true
      // "active" must mean native registration has succeeded; exposing Cancel
      // before this point lets the UI close a Session that does not exist yet.
      exposeControl?.(control)

      for (;;) {
        if (await cancelled()) return
        await command("declare_request")
        if (await cancelled()) return
        await command("start_request")

        let statusVersion = activityVersion
        let status = requestStatus((await command("request_status")).result)

        for (;;) {
          if (await cancelled()) return
          if (status.next_tool?.ready) {
            statusVersion = activityVersion
            const approved = await command(
              "approve_tool",
              status.turn_id,
              status.next_tool.tool_index,
            )
            status = requestStatus(approved.result)
            continue
          }

          if (
            status.model_finished
            && sameUInt64(status.tools_completed, status.tools_seen)
          ) {
            const completed = await command("complete_request", status.turn_id)
            if (completed.state === "finished") return
            break
          }

          await waitForActivity(statusVersion)
          if (pumpError !== null) throw pumpError
          // cancel_started also wakes waitForActivity. Its native Cancel may
          // already have removed the Session; do not query it again.
          if (await cancelled()) return
          statusVersion = activityVersion
          status = requestStatus((await command("request_status")).result)
        }
      }
    } catch (error) {
      if (!await cancelled()) throw error
    } finally {
      try {
        // A final complete_request can race an incoming Cancel; never close
        // its transport before the correlated terminal event is drained.
        await cancelled()
      } finally {
        signalActivity()

        if (registered) {
          try {
            await command("close")
          } catch {
            // close_runtime below remains mandatory even if the native session
            // has already failed or closed.
          }
        }

        try {
          await value(await session.call("close_runtime", runtimeId))
        } finally {
          await Promise.allSettled([eventPump])
        }
      }
    }
  } finally {
    await restore()
  }
}
