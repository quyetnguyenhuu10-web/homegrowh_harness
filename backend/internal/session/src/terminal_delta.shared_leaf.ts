// @shared-leaf-reason: The Session public surface and the standalone terminal-inbox public surface expose the same ordered ack/reconnect/worker lifecycle; one implementation must preserve state-machine invariants for both.
// @shared-leaf-alternatives: Re-exporting between Public entries creates a Public dependency; duplicating this state machine can diverge on cursor ACK and worker teardown. Each Public entry supplies the actual worker constructor so this owner needs no dependency on a worker entrypoint.
import { randomUUID } from "node:crypto"
import { availableParallelism } from "node:os"
import type { Worker } from "node:worker_threads"
import type { TerminalDeltaHub, TerminalDeltaFrame, TerminalDeltaBatch } from "./terminal_delta.contract.js";


/** A real Message Hub channel can be supplied by the Desktop process without
 * importing the Hub implementation or any UI/DB module into this package.
 * The supplied connection is dedicated to this inbox and closed with it.
 */
export type { TerminalDeltaHub } from "./terminal_delta.contract.js";

export type { TerminalDeltaFrame } from "./terminal_delta.contract.js";
export type { TerminalDeltaBatch } from "./terminal_delta.contract.js";

const identity = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function decode(payload: Uint8Array): TerminalDeltaFrame {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload))
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Terminal delta must be a JSON object")
  const item = value as Record<string, unknown>
  if (typeof item.conversationId !== "string" || !identity.test(item.conversationId)
    || typeof item.terminalId !== "string" || !item.terminalId.startsWith("term-")
    || (item.kind !== "output" && item.kind !== "completed")
    || typeof item.bytesBase64 !== "string" || !base64.test(item.bytesBase64)
    || (item.kind === "completed" && item.bytesBase64.length !== 0))
    throw new TypeError("Terminal delta has an invalid terminal or conversation identity")
  return { conversationId: item.conversationId, terminalId: item.terminalId,
    kind: item.kind, bytesBase64: item.bytesBase64 }
}

export function createTerminalDeltaInboxOwner(hub: TerminalDeltaHub, createWorker: () => Worker, options: {
  address?: string
  workerCount?: number
  onError?: (cause: unknown) => void
} = {}) {
  const address = options.address ?? `desktop.terminal.delta.${randomUUID()}`
  if (!hub || typeof hub.endpoint !== "string" || !hub.endpoint
    || typeof hub.register !== "function" || typeof hub.receive !== "function"
    || typeof hub.close !== "function" || !address || Buffer.byteLength(address) > 128)
    throw new TypeError("Terminal delta inbox requires a valid Message Hub endpoint and address")
  const count = options.workerCount ?? Math.max(2, Math.min(4, availableParallelism()))
  if (!Number.isInteger(count) || count < 1 || count > 64)
    throw new RangeError("Terminal delta worker count must be between 1 and 64")

  const workers: Worker[] = []
  const streamId = randomUUID()
  const listeners = new Set<(conversationId: string) => void>()
  const owners = new Map<string, number>()
  const loads = Array<number>(count).fill(0)
  /** Stable assignment per conversation, balanced by number of owned buffers. */
  const workerFor = (conversationId: string): number => {
    if (!identity.test(conversationId)) throw new TypeError("Invalid conversation ID")
    const existing = owners.get(conversationId)
    if (existing !== undefined) return existing
    const slot = loads.indexOf(Math.min(...loads))
    owners.set(conversationId, slot)
    loads[slot]!++
    return slot
  }
  type Response = { frames?: TerminalDeltaFrame[]; batch?: Omit<TerminalDeltaBatch, "streamId">; acknowledged?: number; error?: unknown }
  const pending = new Map<number, { resolve(response: Response): void; reject(reason: unknown): void }>()
  let nextId = 0
  let started = false
  let closed = false
  let failed: unknown = null
  let workerFailed = false
  let generation = 0
  let reconnecting = false
  const fail = (cause: unknown) => {
    if (closed) return
    if (workerFailed) {
      for (const request of pending.values()) request.reject(cause)
      pending.clear()
    }
    if (failed !== null) return
    failed = cause
    options.onError?.(cause)
  }

  for (let index = 0; index < count; index++) {
    const worker = createWorker()
    worker.on("error", cause => { workerFailed = true; fail(cause) })
    worker.on("exit", code => { if (!closed) { workerFailed = true; fail(new Error(`Terminal delta worker ${index} exited: ${code}`)) } })
    worker.on("message", (message: Response & { id: number }) => {
      const request = pending.get(message.id)
      if (!request) { fail(new Error("Uncorrelated terminal delta worker response")); return }
      pending.delete(message.id)
      if (message.error) request.reject(message.error)
      else request.resolve(message)
    })
    workers.push(worker)
  }

  const request = (conversationId: string, message: Record<string, unknown>): Promise<Response> => {
    if (!started || closed || workerFailed)
      return Promise.reject(failed ?? new Error("Terminal delta inbox is not active"))
    if (!identity.test(conversationId)) return Promise.reject(new TypeError("Invalid conversation ID"))
    const id = ++nextId
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      workers[workerFor(conversationId)]!.postMessage({ ...message, id, conversationId })
    })
  }
  const listen = (connection: TerminalDeltaHub, handle: string, token: number) => {
    void (async () => {
      for (;;) {
        if (closed || token !== generation) return
        const message = await connection.receive(handle)
        if (closed || token !== generation) return
        if (message.kind !== "data") continue
        const frame = decode(message.payload)
        workers[workerFor(frame.conversationId)]!.postMessage({ type: "push", frame })
        for (const listener of listeners) listener(frame.conversationId)
      }
    })().catch(cause => { if (!closed && token === generation) fail(cause) })
  }
  return {
    address,
    endpoint: hub.endpoint,
    workerCount: count,
    streamId,
    workerFor,
    subscribe(listener: (conversationId: string) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    /** Register one address for every conversation before any TerminalRun. */
    async start(): Promise<void> {
      if (started || closed) throw new Error("Terminal delta inbox already started or closed")
      const handle = await hub.register(address)
      if (closed) throw new Error("Terminal delta inbox closed during registration")
      started = true
      listen(hub, handle, ++generation)
    },
    /** Explicit transport replacement. Retains every worker buffer and cursor;
     * cannot recover a crashed worker or change the native endpoint implicitly. */
    async reconnect(connection: TerminalDeltaHub): Promise<void> {
      if (!started || closed || workerFailed || reconnecting || connection.endpoint !== hub.endpoint) throw {
        source: "desktop_terminal_inbox", operation: "reconnect", type: "state_error",
        message: "Reconnect requires a live worker set and the same endpoint", data: [], causes: [],
      }
      reconnecting = true
      ++generation
      hub.close()
      try {
        const handle = await connection.register(address)
        if (closed) { connection.close(); throw new Error("Inbox closed during reconnect") }
        hub = connection
        failed = null
        listen(hub, handle, generation)
      } finally { reconnecting = false }
    },
    peek: async (conversationId: string) => (await request(conversationId, { type: "read", drain: false })).frames!,
    /** Non-destructive compatibility read. Consumers must use readBatch + ack. */
    drain: async (conversationId: string) => (await request(conversationId, { type: "read", drain: false })).frames!,
    async readBatch(conversationId: string): Promise<TerminalDeltaBatch> {
      return { streamId, ...(await request(conversationId, { type: "batch" })).batch! }
    },
    async ack(conversationId: string, cursor: number): Promise<void> { await request(conversationId, { type: "ack", cursor }) },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      ++generation
      hub.close()
      for (const pendingRequest of pending.values()) pendingRequest.reject(new Error("Terminal delta inbox closed"))
      pending.clear()
      listeners.clear()
      await Promise.all(workers.map(worker => worker.terminate()))
    },
  }
}
