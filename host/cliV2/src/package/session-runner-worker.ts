import type { WorkerRequest, WorkerResponse } from "./session-runner.js"
import { normalize_error } from "@hh/plugin-loader"
import {
  prepareSessionRunnerLocal,
  runSessionModelLocal,
  type SessionEventBuffer,
  type SessionRunControl,
} from "./session-runner-local.js"

const controls = new Map<number, SessionRunControl>()

try {
  await prepareSessionRunnerLocal()
  self.postMessage({ type: "ready", ok: true } satisfies WorkerResponse)
} catch (error) {
  self.postMessage({ type: "ready", ok: false, error: normalize_error(error, { source: "host_session_worker", operation: "prepare_session" }) } satisfies WorkerResponse)
}

self.onmessage = (message: MessageEvent<WorkerRequest>) => {
  const request = message.data
  if (request.type === "cancel") {
    const control = controls.get(request.id)
    if (control === undefined) {
      self.postMessage({ type: "cancel_result", requestId: request.requestId, ok: false, error: {
        source: "host_cli", operation: "cancel", type: "state_error",
        message: "Session is no longer active", data: [{ run_id: request.id }], causes: [],
      } } satisfies WorkerResponse)
      return
    }
    void control.cancel().then(() => {
      self.postMessage({ type: "cancel_result", requestId: request.requestId, ok: true } satisfies WorkerResponse)
      return undefined
    }, (error: unknown) => {
      self.postMessage({ type: "cancel_result", requestId: request.requestId, ok: false, error: normalize_error(error, { source: "host_session_worker", operation: "cancel" }) } satisfies WorkerResponse)
    })
    return
  }

  const sink: SessionEventBuffer = {
    push(...events) {
      for (const event of events) {
        self.postMessage({ type: "event", id: request.id, event } satisfies WorkerResponse)
      }
      return events.length
    },
  }

  void runSessionModelLocal(request.config, sink, (control) => {
    controls.set(request.id, control)
    self.postMessage({ type: "control_ready", id: request.id } satisfies WorkerResponse)
  })
    .then(() => {
      controls.delete(request.id)
      self.postMessage({ type: "done", id: request.id } satisfies WorkerResponse)
    })
    .catch((error) => {
      controls.delete(request.id)
      self.postMessage({ type: "error", id: request.id, error: normalize_error(error, { source: "host_session_worker", operation: "run_session" }) } satisfies WorkerResponse)
    })
}
