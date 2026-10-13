import type { RuntimeEvent } from "../runtime.js"
import { normalize_error } from "@hh/plugin-loader"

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
  appendEvent(directory: string, file: string, event: RuntimeEvent): Promise<AppendUserResult>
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

export async function createDatabaseApi(): Promise<DatabaseApi> {
  const worker = new Worker(new URL("./database-worker.ts", import.meta.url).href) as Worker & {
    unref(): void
  }
  const pending = new Map<number, PendingRequest>()
  let nextRequestId = 1

  let resolveReady!: () => void
  let rejectReady!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })

  worker.onmessage = (event: MessageEvent<DatabaseWorkerMessage>) => {
    if ("type" in event.data) {
      if (event.data.ok) resolveReady()
      else rejectReady(event.data.error)
      return
    }
    const response = event.data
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

  await ready
  worker.unref()

  const call = <T>(method: DatabaseWorkerMethod, ...args: unknown[]): Promise<T> => {
    const id = nextRequestId++
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      })
      const request: DatabaseWorkerRequest = { id, method, args }
      worker.postMessage(request)
    })
  }

  return {
    async appendEvent(directory, file, event) {
      const appended = await call<AppendUserResult>("append_event", directory, file, event)
      event.row_position = appended.row_position
      return appended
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
