import { randomUUID } from "node:crypto"
import { Worker } from "node:worker_threads"
import { STORE_OPERATIONS } from "../../../lib/conversation-store/dist/index.js"
import { invokeSessionModel, invokeSessionRuntime } from "../../../lib/session-runtime-v2/dist/index.js"
import { normalize_error, type HHError } from "@hh/error-contract"

/** The Chat Workspace owns composition. Libraries never discover peers, import
 * one another, or participate in the Plugin Loader's manifest lifecycle.
 */
type LibraryResult<T> = { value: T; error: null } | { value: null; error: HHError }
type LibraryHandle = { invoke(name: string, input: Record<string, unknown>): Promise<LibraryResult<unknown>> }
type Port = (name: string, input: Record<string, unknown>) => Promise<LibraryResult<unknown>>
type Lane = "database" | "stream" | "control"
type Pending = {
  requestId: string; operation: string
  call: () => Promise<LibraryResult<unknown>>
  finish: (result: LibraryResult<unknown>) => void
}
const capacities: Record<Lane, { active: number; queued: number }> = {
  database: { active: 16, queued: 512 },
  stream: { active: 64, queued: 128 },
  control: { active: 8, queued: 64 },
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const failure = (operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = []): LibraryResult<never> =>
  ({ value: null, error: { source: "chat_workspace_libraries", operation, type, message, data, causes } })

export type LibraryRegistry = {
  resolve(capability: string): Promise<LibraryResult<LibraryHandle>>
  close(): void
  stats(): Record<Lane, { active: number; queued: number }>
}

/**
 * Direct library handles with a bounded *in-process* request scheduler.
 * No Plugin Service, Hub RPC, manifest, Loader, or dynamic capability scan.
 * Each completed request carries the originating library's six-field error.
 */
export function createLibraryRegistry(): LibraryRegistry {
  // SQLite's native query APIs can be synchronous. Running them on this
  // backend's event loop would freeze the Session command/event loop when a
  // database stalls. This dedicated I/O worker is a *service*, not another
  // conversation timeline RAM buffer (the four session_row_ram workers remain
  // the only authoritative row owners).
  const databaseWorker = new Worker(new URL("./database_service.worker.mjs", import.meta.url))
  let nextDatabaseRequestId = 0
  const databasePending = new Map<number, (result: LibraryResult<unknown>) => void>()
  let databaseFailure: HHError | null = null
  const databaseUnavailable = (reason: unknown, operation: string): HHError => ({
    source: "chat_workspace_libraries", operation, type: "dependency_error",
    message: "Conversation Store worker is unavailable", data: [],
    causes: [normalize_error(reason, { source: "database", operation })],
  })
  const stopDatabase = (reason: unknown) => {
    if (databaseFailure !== null) return
    databaseFailure = databaseUnavailable(reason, "database_worker")
    for (const finish of databasePending.values()) finish({ value: null, error: databaseFailure })
    databasePending.clear()
  }
  databaseWorker.on("message", (message: unknown) => {
    if (!record(message) || typeof message.id !== "number"
      || !Number.isSafeInteger(message.id)) {
      stopDatabase({ source: "database", operation: "worker_message", type: "protocol_error",
        message: "Invalid Conversation Store response identity", data: [], causes: [] })
      return
    }
    const finish = databasePending.get(message.id)
    if (!finish) {
      if (!closed) stopDatabase({ source: "database", operation: "worker_message", type: "protocol_error",
        message: "Uncorrelated Conversation Store response", data: [{ id: message.id }], causes: [] })
      return
    }
    databasePending.delete(message.id)
    const result = message.result
    if (!record(result) || !("value" in result) || !("error" in result)
      || result.error !== null && !record(result.error)) {
      const issue = { source: "database", operation: "worker_message", type: "protocol_error",
        message: "Invalid Conversation Store Result envelope", data: [{ id: message.id }], causes: [] }
      finish({ value: null, error: issue })
      stopDatabase(issue)
      return
    }
    finish(result as LibraryResult<unknown>)
  })
  databaseWorker.on("error", stopDatabase)
  databaseWorker.on("exit", code => stopDatabase({ source: "database", operation: "worker_exit",
    type: "process_error", message: `Conversation Store worker exited with code ${code}`,
    data: [{ exit_code: code }], causes: [] }))
  const invokeDatabase = (operation: string, input: Record<string, unknown>): Promise<LibraryResult<unknown>> => {
    if (databaseFailure !== null) return Promise.resolve({ value: null, error: databaseFailure })
    const id = ++nextDatabaseRequestId
    return new Promise(resolve => {
      databasePending.set(id, resolve)
      try { databaseWorker.postMessage({ id, operation, input }) }
      catch (cause) { databasePending.delete(id); resolve({ value: null, error: databaseUnavailable(cause, operation) }) }
    })
  }
  const operations = new Set<string>(Object.values(STORE_OPERATIONS))
  const ports: Record<string, Port> = {
    "database.events": (name, input) => {
      if (!operations.has(name))
        return Promise.resolve(failure(name, "validation_error", "Unsupported Conversation Store operation", [{ name }]))
      return invokeDatabase(name, input)
    },
    "session.runtime": (name, input) => invokeSessionRuntime(name, input),
    "session.model": (name, input) => invokeSessionModel(name, input),
  }
  const pending: Record<Lane, Pending[]> = { database: [], stream: [], control: [] }
  const active: Record<Lane, number> = { database: 0, stream: 0, control: 0 }
  let closed = false
  const shutdown = () => failure("invoke", "state_error", "Chat Workspace library registry is closed")

  const pump = (lane: Lane) => {
    const queue = pending[lane]
    const limit = capacities[lane].active
    while (!closed && active[lane] < limit && queue.length > 0) {
      const work = queue.shift()!
      active[lane]++
      // Never invoke a library synchronously inside a Renderer callback.
      void Promise.resolve().then(work.call).then(
        result => {
          active[lane]--
          work.finish(result)
          pump(lane)
        },
        cause => {
          active[lane]--
          work.finish(failure(work.operation, "dependency_error", "Library invocation threw",
            [{ request_id: work.requestId, operation: work.operation }],
            [normalize_error(cause, { source: "chat_workspace_libraries", operation: work.operation })]))
          pump(lane)
        },
      )
    }
  }
  const submit = (lane: Lane, operation: string, call: Pending["call"]): Promise<LibraryResult<unknown>> => {
    if (closed) return Promise.resolve(shutdown())
    const requestId = randomUUID()
    const queue = pending[lane]
    const capacity = capacities[lane]
    if (queue.length + active[lane] >= capacity.active + capacity.queued)
      return Promise.resolve(failure(operation, "buffer_full", "Library request buffer reached capacity",
        [{ request_id: requestId, lane, operation }]))
    return new Promise(resolve => {
      queue.push({ requestId, operation, call, finish: resolve })
      pump(lane)
    })
  }
  return {
    async resolve(capability: string) {
      if (closed) return shutdown()
      const port = Object.hasOwn(ports, capability) ? ports[capability] : undefined
      if (!port) return failure("resolve", "dependency_error", "Unknown library capability", [{ capability }])
      const handle: LibraryHandle = {
        invoke(name, input) {
          if (!record(input) || typeof name !== "string" || !name)
            return Promise.resolve(failure("invoke", "validation_error", "Invalid library request", [{ capability, name }]))
          const lane: Lane = capability === "database.events" ? "database"
            : name === "stream_event" ? "stream" : "control"
          return submit(lane, name, () => port(name, input))
        },
      }
      return { value: handle, error: null }
    },
    close() {
      if (closed) return
      closed = true
      stopDatabase({ source: "database", operation: "close", type: "state_error",
        message: "Conversation Store service is closed", data: [], causes: [] })
      void databaseWorker.terminate()
      for (const lane of Object.keys(pending) as Lane[])
        for (const request of pending[lane].splice(0)) request.finish(shutdown())
    },
    stats() {
      return {
        database: { active: active.database, queued: pending.database.length },
        stream: { active: active.stream, queued: pending.stream.length },
        control: { active: active.control, queued: pending.control.length },
      }
    },
  }
}
