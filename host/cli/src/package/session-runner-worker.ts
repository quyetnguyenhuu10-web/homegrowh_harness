import type { PreparedSessionConfig } from "../lib/session-config-api.js"
import {
  prepareSessionRunnerLocal,
  runSessionModelLocal,
  type SessionEvent,
  type SessionEventBuffer,
} from "./session-runner-local.js"

type RunRequest = {
  type: "run"
  id: number
  config: PreparedSessionConfig
  applyAccess: boolean
}

type WorkerMessage = RunRequest

type WorkerResponse =
  | { type: "ready"; ok: true }
  | { type: "ready"; ok: false; error: unknown }
  | { type: "event"; id: number; event: SessionEvent }
  | { type: "done"; id: number }
  | { type: "error"; id: number; error: unknown }

try {
  await prepareSessionRunnerLocal()
  self.postMessage({ type: "ready", ok: true } satisfies WorkerResponse)
} catch (error) {
  self.postMessage({ type: "ready", ok: false, error } satisfies WorkerResponse)
}

self.onmessage = (message: MessageEvent<WorkerMessage>) => {
  const request = message.data
  if (request.type !== "run") return

  const sink: SessionEventBuffer = {
    push(...events) {
      for (const event of events) {
        self.postMessage({ type: "event", id: request.id, event } satisfies WorkerResponse)
      }
      return events.length
    },
  }

  void runSessionModelLocal(request.config, sink, request.applyAccess)
    .then(() => {
      self.postMessage({ type: "done", id: request.id } satisfies WorkerResponse)
    })
    .catch((error) => {
      self.postMessage({ type: "error", id: request.id, error } satisfies WorkerResponse)
    })
}

