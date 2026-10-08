import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import { PluginRegistry, type HHError, type PluginHandle } from "@hh/plugin-loader"
import type { PreparedSessionConfig } from "../lib/session-config-api.js"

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
  repo_json_path: string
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

async function readRepo(path: string): Promise<Record<string, unknown>> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as unknown
  return objectValue(parsed, "acquire_access", "repo.json")
}

async function writeRepo(path: string, root: Record<string, unknown>): Promise<void> {
  await writeFile(path, `${JSON.stringify(root, null, 2)}\n`, "utf8")
}

async function acquireAccess(repoJsonPath: string): Promise<AccessLease> {
  const options = await readAccessOptions()

  for (;;) {
    const root = await readRepo(repoJsonPath)
    const repository = objectValue(root.repository, "acquire_access", "repo.json.repository")
    const access = repository.access

    if (access === "pending") {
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
    await writeRepo(repoJsonPath, root)

    return {
      ...selected,
      repo_json_path: repoJsonPath,
    }
  }
}

async function restoreAccess(lease: AccessLease): Promise<void> {
  const root = await readRepo(lease.repo_json_path)
  const repository = objectValue(root.repository, "restore_access", "repo.json.repository")
  repository.access = lease.id
  repository.filesystem_access = lease.filesystem_access
  repository.network_access = lease.network_access
  root.repository = repository
  await writeRepo(lease.repo_json_path, root)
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
    filesystem_access: lease.filesystem_access,
    network_access: lease.network_access,
  }

  try {
    const session = await sessionPlugin()

    const opened = await value<{ runtime_id: bigint }>(
      await session.call("open_runtime", config.settings_path),
    )
    const runtimeId = opened.runtime_id

    let commandId = 1n
    let registered = false
    let forwardEvents = false
    let activityVersion = 0
    let wake: (() => void) | null = null
    let pumpError: unknown = null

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

    const command = async (
      name: string,
      ...args: unknown[]
    ): Promise<CommandResult> => value<CommandResult>(
      await session.call(name, runtimeId, commandId++, ...args),
    )

    const eventPump = (async () => {
      try {
        for (;;) {
          const raw = await value<unknown | null>(
            await session.call("stream_event", runtimeId),
          )
          if (raw === null) return

          const event = await value<SessionEvent>(
            await session.call("parse_event", raw),
          )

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

    try {
      await command("register_session", sessionConfig, applyAccess)
      registered = true

      for (;;) {
        await command("declare_request")
        await command("start_request")

        let statusVersion = activityVersion
        let status = requestStatus((await command("request_status")).result)

        for (;;) {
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
          statusVersion = activityVersion
          status = requestStatus((await command("request_status")).result)
        }
      }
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
  } finally {
    await restore()
  }
}
