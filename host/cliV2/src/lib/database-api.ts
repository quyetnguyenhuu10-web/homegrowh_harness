import type { RuntimeEvent } from "../runtime.js"
import { normalize_error } from "../../../../package/error_contract/error.mjs"
import { randomUUID } from "node:crypto"
import { deserialize, serialize } from "node:v8"
import { dirname, resolve } from "node:path"
import { readFile } from "node:fs/promises"
import { HubChannel } from "../../../../lib/message_hub/ts/hub-channel.js"
import { startPluginHubService, type PluginHubService } from "./plugin-hub-client.js"

export type DatabaseHistory = { messages: Array<Record<string, unknown>> }

// HH-DB-CANONICAL-20261011: database plugin owns the materialized canonical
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

export async function createDatabaseApi(sharedHub?: HubChannel): Promise<DatabaseApi> {
  const runtimePath = resolve(import.meta.dir, "../../../../configs/runtimev2.toml")
  const config = Bun.TOML.parse(await readFile(runtimePath, "utf8")) as {
    runtime: { session_runtime_executable: { path: string } }
  }
  const executable = resolve(dirname(runtimePath), config.runtime.session_runtime_executable.path)
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\hh-host-database-${randomUUID()}`
    : `/tmp/hh-host-database-${randomUUID()}.sock`
  const hub = sharedHub ?? await HubChannel.own(endpoint, executable)
  // Standalone API users (including native integration tests) own an isolated
  // service. Production Host passes its shared Hub and owns the one service.
  let standaloneService: PluginHubService | undefined
  if (!sharedHub) {
    try {
      standaloneService = await startPluginHubService(hub)
    } catch (error) {
      hub.close()
      throw error
    }
  }
  const closeOwnedHub = async (): Promise<void> => {
    try { await standaloneService?.close() } finally { if (!sharedHub) hub.close() }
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
  let worker: Worker & {
    unref(): void
  }
  try {
    worker = new Worker(script.href, { env: {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
        entry[1] !== undefined)),
      HH_DB_HUB_ENDPOINT: hub.endpoint,
      HH_DB_HUB_EXECUTABLE: hub.executable,
      HH_DB_REQUESTS_ADDRESS: requestsAddress,
      HH_DB_RESPONSES_ADDRESS: responsesAddress,
    } }) as typeof worker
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
      consume(deserialize(Buffer.from(message.payload)) as DatabaseWorkerMessage)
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
    await worker.terminate()
    await closeOwnedHub()
    throw error
  }
  worker.unref()

  const call = <T>(method: DatabaseWorkerMethod, ...args: unknown[]): Promise<T> => {
    if (closing) return Promise.reject({ source: "host_database_worker", operation: method,
      type: "closed", message: "Database Worker has closed", data: [], causes: [] })
    const id = nextRequestId++
    return new Promise<T>((done, reject) => {
      pending.set(id, {
        resolve: (value) => done(value as T),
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
      await worker.terminate()
      await closeOwnedHub()
    },
    async appendEvent(directory, file, event) {
      const appended = await call<AppendUserResult>("append_event", directory, file, event)
      event.row_position = appended.row_position
      return appended
    },
    saveTerminalResult(directory, file, terminalId, commandId, bytesBase64) {
      return call<void>("save_terminal_result", directory, file, terminalId, commandId, bytesBase64)
    },
    readTerminalStream(directory, file, terminalId, commandId) {
      return call<{ ansiBase64: string; completed: boolean }>("read_terminal_stream",
        directory, file, terminalId, commandId)
    },
    page(directory, file, before, limit = 120, after) {
      return call("page", directory, file, before, limit, after)
    },
    async appendUser(directory, file, event) {
      const appended = await call<AppendUserResult>("append_user", directory, file, event)
      event.row_position = appended.row_position
      return appended
    },
    readMessageBody(directory, file) {
      return call<DatabaseHistory | null>("read_message_body", directory, file)
    },
    materializeNormalizedHistory(directory, file) {
      return call<MaterializedHistoryResult>("materialize_normalized_history", directory, file)
    },
    readNormalizedHistory(directory, file) {
      return call<DatabaseHistory | null>("read_normalized_history", directory, file)
    },
    readProtocolHistory(directory, file, endpointUrl, includeThinkingInHistory = true) {
      return call<DatabaseProtocolHistory>(
        "read_protocol_history", directory, file, endpointUrl, includeThinkingInHistory,
      )
    },
    getSessionCurrent(directory, file) {
      return call<DatabaseSessionCurrent | null>("get_session_current", directory, file)
    },
  }
}
