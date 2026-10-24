import { randomUUID } from "node:crypto"
import { createConversationStore, STORE_OPERATIONS, type StoreOperation } from "../../../lib/conversation-store/dist/index.js"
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
  const store = createConversationStore()
  const operations = new Set<string>(Object.values(STORE_OPERATIONS))
  const ports: Record<string, Port> = {
    "database.events": (name, input) => {
      if (!operations.has(name))
        return Promise.resolve(failure(name, "validation_error", "Unsupported Conversation Store operation", [{ name }]))
      return store.invoke(name as StoreOperation, input)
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
