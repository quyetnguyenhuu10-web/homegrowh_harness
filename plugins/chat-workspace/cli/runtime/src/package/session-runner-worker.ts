import type { WorkerRequest, WorkerResponse } from "./session-runner.contract.js";
import { serialize, deserialize } from "node:v8"
import { isJsonObject } from "../lib/json-object.shared_leaf.js"
import type { hostError } from "../error.shared_leaf.js"
import type { PreparedSessionConfig } from "../lib/session-config-api.contract.js";
import type { SessionEventBuffer, SessionRunControl } from "./session-runner-local.contract.js";
import type { ScheduleVendorDeadline } from "./vendor-idle-watchdog.contract.js"

type HHError = ReturnType<typeof hostError>
type NormalizeError = (cause: unknown, context: {
  source: string; operation: string; data?: unknown[]
}) => HHError
type WorkerHubConnection = {
  register(address: string): Promise<string>
  send(address: string, payload: Uint8Array, replyAddress?: string): Promise<string>
  receive(handle: string): Promise<{
    kind: "data" | "receipt"; status: string; message_id: string; payload: Uint8Array
  }>
  close(): void
}

/** One native Session Worker implementation. The actual Public executable
 * injects the canonical Hub, normalization and resident Session operation
 * inside this Worker, preserving all event order, cancel IDs and isolation. */
export async function installSessionRunnerWorker(ports: {
  connectHub(endpoint: string, executable: string): Promise<WorkerHubConnection>
  normalizeError: NormalizeError
  runSessionModelLocal(
    config: PreparedSessionConfig,
    buffer: SessionEventBuffer,
    exposeControl?: (control: SessionRunControl) => void,
    onFailure?: (cause: unknown) => void,
    errors?: { normalizeError: NormalizeError; scheduleVendorDeadline: ScheduleVendorDeadline },
  ): Promise<void>
}): Promise<void> {
const normalize_error: NormalizeError = (cause, context) => ports.normalizeError(cause, context)
const scheduleVendorDeadline: ScheduleVendorDeadline = (delayMs, callback) => {
  try {
    const timer = setTimeout(callback, delayMs)
    return () => { clearTimeout(timer) }
  } catch (cause) {
    throw normalize_error(cause, { source: "host_cli", operation: "schedule_vendor_deadline",
      data: [{ delay_ms: delayMs }] })
  }
}

const controls = new Map<number, SessionRunControl>()
const hubEndpoint = process.env.HH_RUNNER_HUB_ENDPOINT
const hubExecutable = process.env.HH_RUNNER_HUB_EXECUTABLE
const requestAddress = process.env.HH_RUNNER_REQUESTS_ADDRESS
const responseAddress = process.env.HH_RUNNER_RESPONSES_ADDRESS
let hub: WorkerHubConnection | null = null
let receiveHandle: string | null = null
let hubStartupError: HHError | null = null
let outbound = Promise.resolve()

function isPreparedSessionConfig(value: unknown): value is PreparedSessionConfig {
  return isJsonObject(value) && typeof value.repo_json_path === "string"
    && isJsonObject(value.model) && typeof value.model.id === "string"
    && isJsonObject(value.protocol) && typeof value.protocol.registry_path === "string"
    && isJsonObject(value.conversation) && Array.isArray(value.conversation.history)
    && isJsonObject(value.conversation.current)
    && typeof value.conversation.terminal_owner_id === "string"
    && typeof value.conversation.conversation_db_path === "string"
    && isJsonObject(value.tools) && Array.isArray(value.tools.definitions)
    && isJsonObject(value.context) && typeof value.context.limit_tokens === "number"
    && isJsonObject(value.runtime) && typeof value.runtime.runtime_path === "string"
}
type DecodedWorkerRequest = WorkerRequest | { type: "invalid_run"; id: number; error: HHError }
function decodeWorkerRequest(value: unknown): DecodedWorkerRequest {
  if (!isJsonObject(value) || typeof value.id !== "number" || !Number.isSafeInteger(value.id))
    throw new Error("Invalid Session worker request")
  if (value.type === "cancel" && typeof value.requestId === "number"
    && Number.isSafeInteger(value.requestId))
    return { type: "cancel", id: value.id, requestId: value.requestId }
  if (value.type === "run") {
    if (isPreparedSessionConfig(value.config))
      return { type: "run", id: value.id, config: value.config }
    return { type: "invalid_run", id: value.id, error: {
      source: "host_session_worker", operation: "run_session", type: "protocol_error",
      message: "Invalid Session worker configuration", data: [], causes: [],
    } }
  }
  throw new Error("Invalid Session worker request")
}
if (hubEndpoint && hubExecutable && requestAddress && responseAddress) {
  try {
    hub = await ports.connectHub(hubEndpoint, hubExecutable)
    receiveHandle = await hub.register(requestAddress)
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
  const connection = hub
  if (connection && responseAddress) {
    // Preserve EventPort order even when a native Session emits several
    // snapshots synchronously before the previous Hub send is acknowledged.
    outbound = outbound.then(async () => {
      await connection.send(responseAddress, serialize(response))
      return undefined
    }).catch(error => {
      // A failed Hub send terminates the worker; the Host owns failure dispatch.
      const failure = normalize_error(error, { source: "host_session_worker", operation: "hub_send" })
      self.postMessage({ type: "hub_transport_failure", error: failure })
    })
  } else self.postMessage(response)
}

if (hubStartupError === null) {
  // Session V2 public library is loaded directly by this worker. Opening the
  // native runtime is deferred until a request owns a terminal/conversation.
  emit({ type: "ready", ok: true } satisfies WorkerResponse)
}

function reportHandoffFailure(id: number, cause: unknown): void {
  const timestamp = BigInt(Date.now())
  emit({ type: "event", id, event: {
    sequence: timestamp, timestamp_ms: timestamp,
    source: "host_session_worker", level: 4, type: "session_handoff_failed",
    references: [], data: { error: normalize_error(cause, {
      source: "host_session_worker", operation: "run_session",
    }) },
  } } satisfies WorkerResponse)
}

const handleRequest = (request: DecodedWorkerRequest) => {
  if (request.type === "invalid_run") {
    // The request already has a correlation identity: report its failure to
    // that run rather than killing the entire Hub receiver.
    reportHandoffFailure(request.id, request.error)
    emit({ type: "error", id: request.id, error: request.error } satisfies WorkerResponse)
    return
  }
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

  void ports.runSessionModelLocal(request.config, sink, (control) => {
    controls.set(request.id, control)
    emit({ type: "control_ready", id: request.id } satisfies WorkerResponse)
  }, (cause) => {
    // A pre-request HHError must reach Host and DB even if native shutdown or
    // the repository lock release cannot finish. Retain the original causes.
    reportHandoffFailure(request.id, cause)
  }, { normalizeError: normalize_error, scheduleVendorDeadline })
    .then(() => {
      controls.delete(request.id)
      emit({ type: "done", id: request.id } satisfies WorkerResponse)
      return undefined
    })
    .catch((error) => {
      controls.delete(request.id)
      emit({ type: "error", id: request.id, error: normalize_error(error, { source: "host_session_worker", operation: "run_session" }) } satisfies WorkerResponse)
    })
}
if (hub && receiveHandle) {
  const connection = hub
  const address = receiveHandle
  void (async () => {
    for (;;) {
      const message = await connection.receive(address)
      if (message.kind === "receipt") {
        if (message.status === "failed" || message.status === "unconfirmed")
          throw { source: "message_hub", operation: "runner_response_delivery", type: "dependency_error",
            message: "Runner response delivery was not confirmed",
            data: [{ message_id: message.message_id, delivery_status: message.status }], causes: [] }
        continue
      }
      if (message.kind === "data") {
        const decoded: unknown = deserialize(message.payload)
        handleRequest(decodeWorkerRequest(decoded))
      }
    }
  })().catch(error => {
    emit({ type: "ready", ok: false, error: normalize_error(error,
      { source: "host_session_worker", operation: "hub_receive" }) })
  })
} else if (hubStartupError === null) {
  self.onmessage = (message: MessageEvent<WorkerRequest>) => handleRequest(message.data)
}
}
