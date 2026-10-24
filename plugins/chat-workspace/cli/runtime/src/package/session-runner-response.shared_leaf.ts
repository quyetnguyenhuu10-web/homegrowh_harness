import { isJsonObject } from "../lib/json-object.js"
import type { WorkerResponse } from "./session-runner.public.js"

/** Validate the shared Session worker reply contract before exposing it to the owner. */
export function decodeRunnerResponse(value: unknown): WorkerResponse {
  if (!isJsonObject(value)) throw new Error("Invalid Session worker response envelope")
  if (value.type === "ready" && typeof value.ok === "boolean")
    return value.ok ? { type: "ready", ok: true } : { type: "ready", ok: false, error: value.error }
  if (value.type === "cancel_result" && typeof value.requestId === "number"
    && typeof value.ok === "boolean")
    return value.ok ? { type: "cancel_result", requestId: value.requestId, ok: true }
      : { type: "cancel_result", requestId: value.requestId, ok: false, error: value.error }
  if (typeof value.id === "number" && Number.isSafeInteger(value.id)) {
    if (value.type === "done") return { type: "done", id: value.id }
    if (value.type === "error") return { type: "error", id: value.id, error: value.error }
    if (value.type === "control_ready") return { type: "control_ready", id: value.id }
    if (value.type === "event" && isJsonObject(value.event)
      && (typeof value.event.sequence === "bigint" || typeof value.event.sequence === "number")
      && (typeof value.event.timestamp_ms === "bigint" || typeof value.event.timestamp_ms === "number")
      && typeof value.event.source === "string" && typeof value.event.level === "number"
      && typeof value.event.type === "string" && Array.isArray(value.event.references)) {
      const data = value.event
      if ((typeof data.sequence !== "bigint" && typeof data.sequence !== "number")
        || (typeof data.timestamp_ms !== "bigint" && typeof data.timestamp_ms !== "number")
        || typeof data.source !== "string" || typeof data.level !== "number"
        || typeof data.type !== "string" || !Array.isArray(data.references))
        throw new Error("Invalid Session worker event")
      const refs: unknown[] = data.references
      if (refs.every(ref => isJsonObject(ref)
        && typeof ref.type === "string" && typeof ref.value === "string")) {
        return { type: "event", id: value.id, event: {
          ...data,
          sequence: data.sequence, timestamp_ms: data.timestamp_ms,
          source: data.source, level: data.level, type: data.type,
          references: refs.filter((ref): ref is { type: string; value: string } =>
            isJsonObject(ref) && typeof ref.type === "string" && typeof ref.value === "string"),
          data: data.data,
          ...(data.error === undefined ? {} : { error: data.error }),
          ...(data.result === undefined ? {} : { result: data.result }),
          ...(typeof data.state === "string" ? { state: data.state } : {}),
        } }
      }
    }
  }
  throw new Error("Invalid Session worker response")
}
