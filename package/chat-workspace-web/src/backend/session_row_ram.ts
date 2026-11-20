import { Worker } from "node:worker_threads"
import type { ChatRenderItem, ProtocolError } from "@hh/desktop-protocol/types"

export const ROW_BUFFER_WORKERS = 4

type Operation = "begin" | "remember" | "remove" | "get" | "has" | "rows" | "activeRows"
  | "restoreRows" | "handoff" | "compact" | "forget" | "inspect"
type Failure = ProtocolError
type WorkerReply = { id: number; ok: true; value: unknown }
  | { id: number; ok: false; failure: Failure }
type Pending = { resolve(value: unknown): void; reject(reason: Failure): void }
type Lane = { worker: Worker; pending: Map<number, Pending>; failure: Failure | null }
type Route = { lane: number; identity: number }

function fault(operation: string, message: string, data: unknown[] = [], causes: Failure[] = []): Failure {
  return { source: "chat_workspace", operation, type: "worker_error", message, data, causes }
}

/** Exactly four native worker_threads own all timeline data. Only owner routes
 * and the native active boolean are mirrored in this process. Requests for an
 * owner are serialized by the Worker message queue and each reply is correlated. */
export function createSessionRowRam(port: {
  isError(value: unknown): value is Failure
  normalizeError(cause: unknown, context: { source: string; operation: string; data?: unknown[] }): Failure
}) {
  const { isError: is_hh_error, normalizeError: normalize_error } = port
  const routes = new Map<string, Route>()
  const active = new Set<string>()
  const loads = Array<number>(ROW_BUFFER_WORKERS).fill(0)
  const lanes: Lane[] = []
  let sequence = 0
  let identity = 0
  let disposed = false

  for (let index = 0; index < ROW_BUFFER_WORKERS; index++) {
    const worker = new Worker(new URL(import.meta.url.endsWith(".ts")
      ? "./session_row_ram.worker.public.ts" : "./session_row_ram.worker.js", import.meta.url))
    const lane: Lane = { worker, pending: new Map(), failure: null }
    lanes.push(lane)
    const crash = (reason: Failure) => {
      if (lane.failure) return
      lane.failure = reason
      for (const request of lane.pending.values()) request.reject(reason)
      lane.pending.clear()
    }
    worker.on("message", (reply: WorkerReply) => {
      if (!reply || !Number.isSafeInteger(reply.id)) {
        crash(fault("receive", "Invalid row worker response", [{ worker: index }]))
        return
      }
      const request = lane.pending.get(reply.id)
      if (!request) return
      lane.pending.delete(reply.id)
      if (reply.ok) request.resolve(reply.value)
      else request.reject(is_hh_error(reply.failure) ? reply.failure
        : fault("receive", "Invalid row worker error", [{ worker: index, payload: reply }]))
    })
    worker.on("error", cause => crash(fault("worker", "Session row worker crashed",
      [{ worker: index }], [normalize_error(cause, { source: "chat_workspace", operation: "worker" })])))
    worker.on("exit", code => crash(fault("worker", "Session row worker exited",
      [{ worker: index, exitCode: code }])))
  }
  const locate = (owner: string): Route => {
    const old = routes.get(owner)
    if (old) return old
    const lane = loads.reduce((best, size, candidate) => size < loads[best]! ? candidate : best, 0)
    const route = { lane, identity: ++identity }
    routes.set(owner, route)
    loads[lane]!++
    return route
  }
  const request = <T>(laneIndex: number, operation: Operation, args: Record<string, unknown>): Promise<T> => {
    if (disposed) return Promise.reject(fault(operation, "Session row RAM is disposed"))
    const lane = lanes[laneIndex]!
    if (lane.failure) return Promise.reject(lane.failure)
    const id = ++sequence
    return new Promise<T>((resolve, reject) => {
      lane.pending.set(id, { resolve: value => resolve(value as T), reject })
      try { lane.worker.postMessage({ id, operation, args }) }
      catch (cause) {
        lane.pending.delete(id)
        reject(fault(operation, "Cannot send request to Session row worker",
          [{ worker: laneIndex }], [normalize_error(cause, { source: "chat_workspace", operation: "postMessage",
            // DOMException diagnostics are inherited accessors in Chromium/Bun;
            // capture the native API facts here as well as its own properties.
            data: [{ api: "Worker.postMessage", ...(cause instanceof DOMException
              ? { name: cause.name, message: cause.message, code: cause.code } : {}) }],
          })]))
      }
    })
  }
  const send = <T>(owner: string, operation: Operation, args: Record<string, unknown> = {}): Promise<T> =>
    request<T>(locate(owner).lane, operation, { owner, ...args })

  return {
    workerCount: ROW_BUFFER_WORKERS,
    workerFor(owner: string): number { return locate(owner).lane },
    isActive(owner: string): boolean { return active.has(owner) },
    async begin(owner: string, sendId: string): Promise<void> {
      const route = locate(owner)
      await request<void>(route.lane, "begin", { owner, sendId })
      if (routes.get(owner) === route) active.add(owner)
    },
    remember(owner: string, row: ChatRenderItem): Promise<ChatRenderItem> {
      return send(owner, "remember", { row })
    },
    remove(owner: string, rowId: string): Promise<void> {
      return send(owner, "remove", { rowId })
    },
    get(owner: string, id: string): Promise<ChatRenderItem | undefined> {
      return send(owner, "get", { id })
    },
    has(owner: string, id: string): Promise<boolean> { return send(owner, "has", { id }) },
    rows(owner: string): Promise<ChatRenderItem[]> { return send(owner, "rows") },
    activeRows(owner: string): Promise<ChatRenderItem[]> { return send(owner, "activeRows") },
    restoreRows(owner: string, history: readonly ChatRenderItem[],
      direction: "latest" | "older" | "newer" = "latest",
      ordinals?: readonly bigint[]): Promise<void> {
      return send(owner, "restoreRows", { history, direction, ordinals })
    },
    /** Native/EOF owner calls this only after closure and durable checkpoint.
     * Rows stay in the worker; the acknowledgement carries no timeline payload. */
    async handoff(owner: string, sendId: string, retractUserMessage = false): Promise<void> {
      const route = locate(owner)
      await request<void>(route.lane, "handoff", { owner, sendId, retractUserMessage })
      if (routes.get(owner) === route) active.delete(owner)
    },
    /** Run only after the canonical Session batch and its display index are
     * durable in SQLite. A native active Session is never compacted. The
     * retained IDs cover all currently mounted view cursors; older history
     * is rehydrated from the DB index on demand. */
    compact(owner: string, visibleIds: readonly string[], maxRows: number): Promise<number> {
      if (!Number.isSafeInteger(maxRows) || maxRows < 1
        || !Array.isArray(visibleIds) || visibleIds.some(id => typeof id !== "string" || !id))
        return Promise.reject(fault("compact", "Invalid RAM compaction window"))
      return send(owner, "compact", { visibleIds: [...visibleIds], maxRows })
    },
    async forget(owner: string): Promise<void> {
      const route = routes.get(owner)
      if (!route) return
      await request<void>(route.lane, "forget", { owner })
      if (routes.get(owner) === route) {
        routes.delete(owner)
        active.delete(owner)
        loads[route.lane]!--
      }
    },
    async workerThreadIds(): Promise<number[]> {
      const info = await Promise.all(lanes.map((_, lane) =>
        request<{ threadId: number }>(lane, "inspect", {})))
      return info.map(item => item.threadId)
    },
    async workerOwnerCounts(): Promise<number[]> {
      const info = await Promise.all(lanes.map((_, lane) =>
        request<{ ownerCount: number }>(lane, "inspect", {})))
      return info.map(item => item.ownerCount)
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      const reason = fault("dispose", "Session row RAM disposed")
      for (const lane of lanes) {
        for (const pending of lane.pending.values()) pending.reject(reason)
        lane.pending.clear()
      }
      await Promise.all(lanes.map(lane => lane.worker.terminate()))
      routes.clear()
      active.clear()
      loads.fill(0)
    },
  }
}
