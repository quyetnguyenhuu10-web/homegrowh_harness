import { randomUUID } from "node:crypto"
import { serialize, deserialize } from "node:v8"
import type { hostError } from "../error.shared_leaf.js"
import type { WorkerRequest, WorkerResponse, RunnerWorker, RunnerHubTransport } from "./session-runner.contract.js";
import { decodeRunnerResponse } from "./session-runner-response.shared_leaf.js"
import { isJsonObject } from "../lib/json-object.shared_leaf.js"

function hasUnref(value: unknown): value is { unref(): void } {
  return isJsonObject(value) && typeof value.unref === "function"
}

/** Host Public composition owns the executable Worker entrypoint; the Hub
 * transport owns message addresses, delivery, and error propagation only. */
export async function createHubRunnerWorker(
  hub: RunnerHubTransport,
  spawnWorker: (environment: NodeJS.ProcessEnv) => Worker,
  normalizeError: (cause: unknown, context: { source: string; operation: string }) => ReturnType<typeof hostError>,
): Promise<RunnerWorker> {
  const id = randomUUID()
  const requests = "host.runner." + id + ".requests"
  const responses = "host.runner." + id + ".responses"
  const handle = await hub.register(responses)
  const worker = spawnWorker({ ...process.env, HH_RUNNER_HUB_ENDPOINT: hub.endpoint,
    HH_RUNNER_HUB_EXECUTABLE: hub.executable, HH_RUNNER_REQUESTS_ADDRESS: requests,
    HH_RUNNER_RESPONSES_ADDRESS: responses })
  const pending: WorkerResponse[] = []
  let listener: ((event: MessageEvent<WorkerResponse>) => void) | null = null
  let errorListener: ((event: ErrorEvent) => void) | null = null
  let earlyFailure: ReturnType<typeof hostError> | null = null
  const bridge = {
    get onmessage() { return listener },
    set onmessage(handler: ((event: MessageEvent<WorkerResponse>) => void) | null) {
      listener = handler
      if (handler) {
        for (const response of pending.splice(0))
          handler(new MessageEvent("message", { data: response }))
      }
    },
    get onerror() { return errorListener },
    set onerror(handler: ((event: ErrorEvent) => void) | null) {
      errorListener = handler
      if (handler && earlyFailure) {
        const failure = earlyFailure
        earlyFailure = null
        handler(new ErrorEvent("error", { error: failure, message: failure.message }))
      }
    },
    unref: () => { if (hasUnref(worker)) worker.unref() },
    postMessage(request: WorkerRequest) {
      void hub.send(requests, serialize(request)).catch(error => fail(error))
    },
  }
  const fail = (error: unknown) => {
    const failure = normalizeError(error, { source: "host_session_worker", operation: "hub_transport" })
    if (bridge.onerror) bridge.onerror(new ErrorEvent("error", { error: failure, message: failure.message }))
    else earlyFailure ??= failure
  }
  worker.onerror = event => { fail(event.error ?? event.message) }
  worker.onmessage = (event: MessageEvent<{ type?: string; error?: unknown }>) => {
    if (event.data?.type === "hub_transport_failure") fail(event.data.error)
    else fail(new Error("Unexpected direct Worker message in Hub mode"))
  }
  void (async () => {
    for (;;) {
      const response = await hub.receive(handle)
      if (response.kind !== "data") {
        if (response.status === "failed" || response.status === "unconfirmed")
          throw { source: "message_hub", operation: "runner_delivery", type: "dependency_error",
            message: "Runner request delivery was not confirmed",
            data: [{ message_id: response.message_id, delivery_status: response.status }], causes: [] }
        continue
      }
      const decoded: unknown = deserialize(response.payload)
      const packet = decodeRunnerResponse(decoded)
      if (bridge.onmessage) bridge.onmessage(new MessageEvent("message", { data: packet }))
      else pending.push(packet)
    }
  })().catch(fail)
  return bridge
}
