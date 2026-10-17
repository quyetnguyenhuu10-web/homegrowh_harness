import type { WorkerRequest, WorkerResponse } from "./session-runner.js"
import { normalize_error, type HHError } from "../../../../package/error_contract/error.mjs"
import { serialize, deserialize } from "node:v8"
import { HubChannel } from "./hub-channel.js"
import {
  prepareSessionRunnerLocal,
  runSessionModelLocal,
  configureSessionRunnerPluginHub,
  type SessionEventBuffer,
  type SessionRunControl,
} from "./session-runner-local.js"

const controls = new Map<number, SessionRunControl>()
const hubEndpoint = process.env.HH_RUNNER_HUB_ENDPOINT
const hubExecutable = process.env.HH_RUNNER_HUB_EXECUTABLE
const requestAddress = process.env.HH_RUNNER_REQUESTS_ADDRESS
const responseAddress = process.env.HH_RUNNER_RESPONSES_ADDRESS
let hub: HubChannel | null = null
let receiveHandle: string | null = null
let hubStartupError: HHError | null = null
let outbound = Promise.resolve()
if (hubEndpoint && hubExecutable && requestAddress && responseAddress) {
  try {
    hub = await HubChannel.connect(hubEndpoint, hubExecutable)
    receiveHandle = await hub.register(requestAddress)
    configureSessionRunnerPluginHub(hub)
  } catch (cause) {
    hubStartupError = normalize_error(cause, {
      source: "host_session_worker", operation: "hub_connect",
    })
    hub?.close()
    hub = null
    // The Worker cannot use Hub transport if its initial Hub handshake failed.
    // Report the original six-field error directly, never via Bun's uncaught
    // worker exception stringification or an alternate Session transport.
    self.postMessage({ type: "hub_transport_failure", error: hubStartupError })
  }
}
const emit = (response: WorkerResponse): void => {
  if (hub && responseAddress) {
    // Preserve EventPort order even when a native Session emits several
    // snapshots synchronously before the previous Hub send is acknowledged.
    outbound = outbound.then(async () => {
      await hub!.send(responseAddress, serialize(response))
    }).catch(error => {
      // A failed Hub send terminates the worker; the Host owns failure dispatch.
      const failure = normalize_error(error, { source: "host_session_worker", operation: "hub_send" })
      self.postMessage({ type: "hub_transport_failure", error: failure })
    })
  } else self.postMessage(response)
}

if (hubStartupError === null) {
  try {
    await prepareSessionRunnerLocal()
    emit({ type: "ready", ok: true } satisfies WorkerResponse)
  } catch (error) {
    emit({ type: "ready", ok: false, error: normalize_error(error, { source: "host_session_worker", operation: "prepare_session" }) } satisfies WorkerResponse)
  }
}

const handleRequest = (request: WorkerRequest) => {
  if (request.type === "cancel") {
    const control = controls.get(request.id)
    if (control === undefined) {
      emit({ type: "cancel_result", requestId: request.requestId, ok: false, error: {
        source: "host_cli", operation: "cancel", type: "state_error",
        message: "Session is no longer active", data: [{ run_id: request.id }], causes: [],
      } } satisfies WorkerResponse)
      return
    }
    void control.cancel().then(() => {
      emit({ type: "cancel_result", requestId: request.requestId, ok: true } satisfies WorkerResponse)
      return undefined
    }, (error: unknown) => {
      emit({ type: "cancel_result", requestId: request.requestId, ok: false, error: normalize_error(error, { source: "host_session_worker", operation: "cancel" }) } satisfies WorkerResponse)
    })
    return
  }

  const sink: SessionEventBuffer = {
    push(...events) {
      for (const event of events) {
        emit({ type: "event", id: request.id, event } satisfies WorkerResponse)
      }
      return events.length
    },
  }

  void runSessionModelLocal(request.config, sink, (control) => {
    controls.set(request.id, control)
    emit({ type: "control_ready", id: request.id } satisfies WorkerResponse)
  }, (cause) => {
    // A pre-request HHError must reach Host and DB even if native shutdown or
    // the repository lock release cannot finish. Retain the original causes.
    const timestamp = BigInt(Date.now())
    sink.push({
      sequence: timestamp, timestamp_ms: timestamp,
      source: "host_session_worker", level: 4, type: "session_handoff_failed",
      references: [], data: { error: normalize_error(cause, {
        source: "host_session_worker", operation: "run_session",
      }) },
    })
  })
    .then(() => {
      controls.delete(request.id)
      emit({ type: "done", id: request.id } satisfies WorkerResponse)
    })
    .catch((error) => {
      controls.delete(request.id)
      emit({ type: "error", id: request.id, error: normalize_error(error, { source: "host_session_worker", operation: "run_session" }) } satisfies WorkerResponse)
    })
}
if (hub && receiveHandle) {
  void (async () => {
    for (;;) {
      const message = await hub!.receive(receiveHandle!)
      if (message.kind === "receipt") {
        if (message.status === "failed" || message.status === "unconfirmed")
          throw { source: "message_hub", operation: "runner_response_delivery", type: "dependency_error",
            message: "Runner response delivery was not confirmed",
            data: [{ message_id: message.message_id, delivery_status: message.status }], causes: [] }
        continue
      }
      if (message.kind === "data") handleRequest(deserialize(message.payload) as WorkerRequest)
    }
  })().catch(error => {
    emit({ type: "ready", ok: false, error: normalize_error(error,
      { source: "host_session_worker", operation: "hub_receive" }) })
  })
} else if (hubStartupError === null) {
  self.onmessage = (message: MessageEvent<WorkerRequest>) => handleRequest(message.data)
}
