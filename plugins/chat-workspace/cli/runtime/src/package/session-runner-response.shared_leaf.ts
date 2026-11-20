// @shared-leaf-reason: The in-process Session adapter and independent hub
// transport both validate the same immutable worker response envelope.
// @shared-leaf-alternatives: Duplicating validation could admit inconsistent
// worker replies; neither consumer can own the other's transport lifecycle.
import type { WorkerResponse } from "./session-runner.contract.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Validate the shared Session worker reply contract before exposing it to the owner. */
export function decodeRunnerResponse(value: unknown): WorkerResponse {
  if (!isRecord(value))
    throw new Error("Invalid Session worker response envelope")
  const response = value
  if (response.type === "ready" && typeof response.ok === "boolean")
    return response.ok ? { type: "ready", ok: true } : { type: "ready", ok: false, error: response.error }
  if (response.type === "cancel_result" && typeof response.requestId === "number"
    && typeof response.ok === "boolean")
    return response.ok ? { type: "cancel_result", requestId: response.requestId, ok: true }
      : { type: "cancel_result", requestId: response.requestId, ok: false, error: response.error }
  if (typeof response.id === "number" && Number.isSafeInteger(response.id)) {
    if (response.type === "done") return { type: "done", id: response.id }
    if (response.type === "error") return { type: "error", id: response.id, error: response.error }
    if (response.type === "control_ready") return { type: "control_ready", id: response.id }
    const event = response.event
    if (response.type === "event" && isRecord(event)
      && "sequence" in event
      && (typeof event.sequence === "bigint" || typeof event.sequence === "number")
      && "timestamp_ms" in event
      && (typeof event.timestamp_ms === "bigint" || typeof event.timestamp_ms === "number")
      && "source" in event && typeof event.source === "string"
      && "level" in event && typeof event.level === "number"
      && "type" in event && typeof event.type === "string"
      && "references" in event && Array.isArray(event.references)) {
      const data = event
      if ((typeof data.sequence !== "bigint" && typeof data.sequence !== "number")
        || (typeof data.timestamp_ms !== "bigint" && typeof data.timestamp_ms !== "number")
        || typeof data.source !== "string" || typeof data.level !== "number"
        || typeof data.type !== "string" || !Array.isArray(data.references))
        throw new Error("Invalid Session worker event")
      const refs: unknown[] = data.references
      if (refs.every((ref): ref is { type: string; value: string } =>
        typeof ref === "object" && ref !== null && !Array.isArray(ref)
        && "type" in ref && typeof ref.type === "string"
        && "value" in ref && typeof ref.value === "string")) {
        return { type: "event", id: response.id, event: {
          ...data,
          sequence: data.sequence, timestamp_ms: data.timestamp_ms,
          source: data.source, level: data.level, type: data.type,
          references: refs.filter((ref): ref is { type: string; value: string } =>
            typeof ref === "object" && ref !== null && !Array.isArray(ref)
            && "type" in ref && typeof ref.type === "string"
            && "value" in ref && typeof ref.value === "string"),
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
