import type { PreparedSessionConfig } from "../lib/session-config-api.js"
import type {
  SessionEvent,
  SessionEventBuffer,
  SessionRunControl,
} from "./session-runner-local.js"

export type {
  SessionEvent,
  SessionEventBuffer,
  SessionEventReference,
  UInt64,
  SessionRunControl,
} from "./session-runner-local.js"

export type WorkerRequest = {
  type: "run"
  id: number
  config: PreparedSessionConfig
  applyAccess: boolean
} | { type: "cancel"; id: number; requestId: number }

export type WorkerResponse =
  | { type: "ready"; ok: true }
  | { type: "ready"; ok: false; error: unknown }
  | { type: "event"; id: number; event: SessionEvent }
  | { type: "done"; id: number }
  | { type: "error"; id: number; error: unknown }
  | { type: "control_ready"; id: number }
  | { type: "cancel_result"; requestId: number; ok: true }
  | { type: "cancel_result"; requestId: number; ok: false; error: unknown }

type PendingRun = {
  buffer: SessionEventBuffer
  resolve(): void
  reject(error: unknown): void
  exposeControl?: (control: SessionRunControl) => void
}

const worker = new Worker(new URL("./session-runner-worker.ts", import.meta.url).href) as Worker & {
  unref(): void
}
worker.unref()

const pending = new Map<number, PendingRun>()
const cancellations = new Map<number, { resolve(): void; reject(error: unknown): void }>()
let nextRunId = 1
let nextCancelId = 1
let resolveReady!: () => void
let rejectReady!: (error: unknown) => void
const ready = new Promise<void>((resolve, reject) => {
  resolveReady = resolve
  rejectReady = reject
})

worker.onmessage = (message: MessageEvent<WorkerResponse>) => {
  const response = message.data
  if (response.type === "ready") {
    if (response.ok) resolveReady()
    else rejectReady(response.error)
    return
  }
  if (response.type === "cancel_result") {
    const cancellation = cancellations.get(response.requestId)
    cancellations.delete(response.requestId)
    if (response.ok) cancellation?.resolve()
    else cancellation?.reject(response.error)
    return
  }

  const run = pending.get(response.id)
  if (run === undefined) return
  if (response.type === "control_ready") {
    run.exposeControl?.({ cancel: () => new Promise<void>((resolve, reject) => {
      const requestId = nextCancelId++
      cancellations.set(requestId, { resolve, reject })
      worker.postMessage({ type: "cancel", id: response.id, requestId } satisfies WorkerRequest)
    }) })
    return
  }

  if (response.type === "event") {
    run.buffer.push(response.event)
    return
  }

  pending.delete(response.id)
  if (response.type === "done") run.resolve()
  else run.reject(response.error)
}

worker.onerror = (event) => {
  const error = normalize_error(event.error ?? event.message ?? "Session runner worker failed",
    { source: "host_session_worker", operation: "worker_error" })
  rejectReady(error)
  for (const run of pending.values()) run.reject(error)
  pending.clear()
  for (const cancellation of cancellations.values()) cancellation.reject(error)
  cancellations.clear()
}

export async function prepareSessionRunner(): Promise<void> {
  await ready
}

export async function runSessionModel(
  config: PreparedSessionConfig,
  buffer: SessionEventBuffer,
  applyAccess = true,
  exposeControl?: (control: SessionRunControl) => void,
): Promise<void> {
  await ready
  const id = nextRunId++
  return new Promise<void>((resolve, reject) => {
    pending.set(id, { buffer, resolve, reject, exposeControl })
    worker.postMessage({
      type: "run",
      id,
      config,
      applyAccess,
    } satisfies WorkerRequest)
  })
}
import { normalize_error } from "@hh/plugin-loader"
