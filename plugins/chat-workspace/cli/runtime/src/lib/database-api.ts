import type { RuntimeEvent } from "../runtime.js"
import { normalize_error } from "../../../../../../package/error_contract/error.mjs"
import { randomUUID } from "node:crypto"
import { deserialize, serialize } from "node:v8"
import { dirname, resolve } from "node:path"
import { readFile } from "node:fs/promises"
import { HubChannel } from "../../../../../../lib/message_hub/ts/hub-channel.js"
import { isJsonObject } from "./json-object.js"
import { installedRuntimeConfig } from "./runtime-install.js"

export type DatabaseHistory = { messages: Array<Record<string, unknown>> }

// HH-DB-CANONICAL-20261011: Conversation Store owns the materialized canonical
// history and its endpoint-specific projection. Session still receives
// canonical history because it extends it during native tool loops.
export type MaterializedHistoryResult = { row_position: bigint; message_count: number }
export type DatabaseProtocolHistory = { messages: unknown[] } | { input: unknown[] }

export type DatabaseSessionCurrent = {
  provider?: string
  model_id: string
  messages: Array<Record<string, unknown>>
}

export type AppendUserResult = { row_position: bigint }

export type DatabaseApi = {
  close?(): Promise<void>
  appendEvent(directory: string, file: string, event: RuntimeEvent): Promise<AppendUserResult>
  saveTerminalResult?(directory: string, file: string, terminalId: string,
    commandId: number, bytesBase64: string): Promise<void>
  readTerminalStream?(directory: string, file: string, terminalId: string,
    commandId: number): Promise<{ ansiBase64: string; completed: boolean }>
  page(directory: string, file: string, before?: bigint, limit?: number, after?: bigint): Promise<{ events: RuntimeEvent[]; has_older: boolean; has_newer: boolean }>
  appendUser(
    directory: string,
    file: string,
    event: RuntimeEvent,
  ): Promise<AppendUserResult>
  readMessageBody(directory: string, file: string): Promise<DatabaseHistory | null>
  materializeNormalizedHistory(directory: string, file: string): Promise<MaterializedHistoryResult>
  readNormalizedHistory(directory: string, file: string): Promise<DatabaseHistory | null>
  readProtocolHistory(
    directory: string, file: string, endpointUrl: string,
    includeThinkingInHistory?: boolean,
  ): Promise<DatabaseProtocolHistory>
  getSessionCurrent(directory: string, file: string): Promise<DatabaseSessionCurrent | null>
}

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
  reject(error: unknown): void
}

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
function hasUnref(value: unknown): value is { unref(): void } {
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

export async function createDatabaseApi(sharedHub?: HubChannel): Promise<DatabaseApi> {
  const runtimePath = installedRuntimeConfig()
  const config: unknown = Bun.TOML.parse(await readFile(runtimePath, "utf8"))
  if (!isJsonObject(config) || !isJsonObject(config.runtime)
    || !isJsonObject(config.runtime.session_runtime_executable)
    || typeof config.runtime.session_runtime_executable.path !== "string")
    return invalidResult("runtime_configuration")
  const executable = resolve(dirname(runtimePath), config.runtime.session_runtime_executable.path)
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\hh-host-database-${randomUUID()}`
    : `/tmp/hh-host-database-${randomUUID()}.sock`
  const hub = sharedHub ?? await HubChannel.own(endpoint, executable)
  const closeOwnedHub = async (): Promise<void> => {
    if (!sharedHub) hub.close()
  }
  const namespace = `host.database.${randomUUID()}`
  const requestsAddress = `${namespace}.requests`
  const responsesAddress = `${namespace}.responses`
  let responsesHandle: string
  try { responsesHandle = await hub.register(responsesAddress) }
  catch (error) { await closeOwnedHub(); throw error }
  const script = new URL("./database-worker.ts", import.meta.url)
  // Bun Workers do not preserve URL search parameters in import.meta.url.
  // Explicit Worker environment is a bootstrap locator, never a data channel.
  let worker: Worker
  try {
    worker = new Worker(script.href, { env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
        entry[1] !== undefined)),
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
  if (hasUnref(worker)) worker.unref()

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
