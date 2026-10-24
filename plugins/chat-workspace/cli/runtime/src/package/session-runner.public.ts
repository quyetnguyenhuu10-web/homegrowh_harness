import type { PreparedSessionConfig } from "../lib/session-config-api.js"
import { normalize_error } from "../../../../../../package/error_contract/error.mjs"
import type {
  SessionEvent,
  SessionEventBuffer,
  SessionRunControl,
} from "./session-runner-local.js"
import { SessionRunnerCorrelation } from "./worker-request-correlation.js"
import type { HubChannel } from "./hub-channel.js"
import { createHubRunnerWorker } from "./session-runner.hub-transport.js"
import { isJsonObject } from "../lib/json-object.js"
import { decodeRunnerResponse } from "./session-runner-response.shared_leaf.js"

export type WorkerRequest = {
  type: "run"
  id: number
  config: PreparedSessionConfig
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

export type RunnerWorker = {
  onmessage: ((message: MessageEvent<WorkerResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(request: WorkerRequest): void
  unref(): void
}

function nativeRunnerWorker(): RunnerWorker {
  const worker = new Worker(new URL("./session-runner-worker.ts", import.meta.url).href)
  const adapter: RunnerWorker = {
    onmessage: null,
    onerror: null,
    postMessage(request) { worker.postMessage(request) },
    unref() {
      if (hasUnref(worker)) worker.unref()
    },
  }
  worker.onmessage = (event: MessageEvent<unknown>) => {
    try { adapter.onmessage?.(new MessageEvent("message", { data: decodeRunnerResponse(event.data) })) }
    catch (error) { adapter.onerror?.(new ErrorEvent("error", { error, message: "Invalid direct Session worker response" })) }
  }
  worker.onerror = event => adapter.onerror?.(event)
  return adapter
}

function hasUnref(value: unknown): value is { unref(): void } {
  return isJsonObject(value) && typeof value.unref === "function"
}

// Public owns one correlation registry for each transport/worker pair.
// The optional explicit transport is used by owner tests; the facade exposes
// only the original process-wide runner exports below.
export function createSessionRunnerTransport(worker: RunnerWorker) {
  const correlation = new SessionRunnerCorrelation<PendingRun>()
  worker.unref()

  worker.onmessage = (message: MessageEvent<WorkerResponse>) => {
    const response = message.data
    if (response.type === "ready") {
      if (response.ok) correlation.readySucceeded()
      else correlation.readyFailed(response.error)
      return
    }
    if (response.type === "cancel_result") {
      const cancellation = correlation.takeCancellation(response.requestId)
      if (response.ok) cancellation?.resolve()
      else cancellation?.reject(response.error)
      return
    }

    const run = correlation.findRun(response.id)
    if (run === undefined) return
    if (response.type === "control_ready") {
      run.exposeControl?.({ cancel: () => new Promise<void>((resolve, reject) => {
        const requestId = correlation.addCancellation({ resolve, reject })
        try {
          worker.postMessage({ type: "cancel", id: response.id, requestId } satisfies WorkerRequest)
        } catch (error) {
          correlation.takeCancellation(requestId)
          reject(error)
        }
      }) })
      return
    }

    if (response.type === "event") {
      run.buffer.push(response.event)
      return
    }

    correlation.takeRun(response.id)
    if (response.type === "done") run.resolve()
    else run.reject(response.error)
  }

  worker.onerror = (event) => {
    const error = normalize_error(event.error ?? event.message ?? "Session runner worker failed",
      { source: "host_session_worker", operation: "worker_error" })
    const { runs, cancellations } = correlation.failed(error)
    for (const run of runs) run.reject(error)
    for (const cancellation of cancellations) cancellation.reject(error)
  }

  async function prepareWorker(): Promise<void> {
    await correlation.ready
  }

  async function runWorker(
    config: PreparedSessionConfig,
    buffer: SessionEventBuffer,
    exposeControl?: (control: SessionRunControl) => void,
  ): Promise<void> {
    await correlation.ready
    return new Promise<void>((resolve, reject) => {
      const id = correlation.addRun({ buffer, resolve, reject, exposeControl })
      try {
        worker.postMessage({ type: "run", id, config } satisfies WorkerRequest)
      } catch (error) {
        correlation.takeRun(id)
        reject(error)
      }
    })
  }

  return { prepareSessionRunner: prepareWorker, runSessionModel: runWorker }
}

// The direct Worker remains available to owner tests and non-Hub clients,
// but production Hub startup must not create a second, unused Worker.
let productionTransport: ReturnType<typeof createSessionRunnerTransport> | null = null
let productionHub: Promise<void> | null = null
function transport(): ReturnType<typeof createSessionRunnerTransport> {
  productionTransport ??= createSessionRunnerTransport(
    nativeRunnerWorker(),
  )
  return productionTransport
}
export function prepareSessionRunner(hub?: HubChannel): Promise<void> {
  if (hub !== undefined && productionHub === null) {
    productionHub = (async () => {
      productionTransport = createSessionRunnerTransport(await createHubRunnerWorker(hub))
      await productionTransport.prepareSessionRunner()
    })()
  }
  return productionHub ?? transport().prepareSessionRunner()
}
export function runSessionModel(
  config: PreparedSessionConfig, buffer: SessionEventBuffer,
  exposeControl?: (control: SessionRunControl) => void,
): Promise<void> {
  return (productionHub ?? Promise.resolve()).then(() =>
    transport().runSessionModel(config, buffer, exposeControl))
}
