import type { PreparedSessionConfig } from "../lib/session-config-api.js"
import type {
  SessionEvent,
  SessionEventBuffer,
} from "./session-runner-local.js"

export type {
  SessionEvent,
  SessionEventBuffer,
  SessionEventReference,
  UInt64,
} from "./session-runner-local.js"

type WorkerRunRequest = {
  type: "run"
  id: number
  config: PreparedSessionConfig
  applyAccess: boolean
}

type WorkerResponse =
  | { type: "ready"; ok: true }
  | { type: "ready"; ok: false; error: unknown }
  | { type: "event"; id: number; event: SessionEvent }
  | { type: "done"; id: number }
  | { type: "error"; id: number; error: unknown }

type PendingRun = {
  buffer: SessionEventBuffer
  resolve(): void
  reject(error: unknown): void
}

const worker = new Worker(new URL("./session-runner-worker.ts", import.meta.url).href) as Worker & {
  unref(): void
}
worker.unref()

const pending = new Map<number, PendingRun>()
let nextRunId = 1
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

  const run = pending.get(response.id)
  if (run === undefined) return

  if (response.type === "event") {
    run.buffer.push(response.event)
    return
  }

  pending.delete(response.id)
  if (response.type === "done") run.resolve()
  else run.reject(response.error)
}

worker.onerror = (event) => {
  const error = event.error ?? new Error(event.message || "Session runner worker failed")
  rejectReady(error)
  for (const run of pending.values()) run.reject(error)
  pending.clear()
}

export async function prepareSessionRunner(): Promise<void> {
  await ready
}

export async function runSessionModel(
  config: PreparedSessionConfig,
  buffer: SessionEventBuffer,
  applyAccess = true,
): Promise<void> {
  await ready
  const id = nextRunId++
  return new Promise<void>((resolve, reject) => {
    pending.set(id, { buffer, resolve, reject })
    worker.postMessage({
      type: "run",
      id,
      config,
      applyAccess,
    } satisfies WorkerRunRequest)
  })
}
