import type { SessionEvent } from "./session-runner-local.contract.js";
import type { hostError } from "../error.shared_leaf.js"
import { isJsonObject } from "../lib/json-object.shared_leaf.js"

type HHError = ReturnType<typeof hostError>
type ErrorPort = {
  isError(value: unknown): value is HHError
  normalizeError(value: unknown, context: { source: string; operation: string }): HHError
}

function object(value: unknown): Record<string, unknown> | null {
  return isJsonObject(value) ? value : null
}

function nonNullError(value: unknown): unknown {
  return value === null || value === undefined || value === false ? undefined : value
}

/** Recognize failure facts independently of the EventPort event's type name. */
export function sessionEventFailure(event: SessionEvent, errors: ErrorPort): HHError | null {
  const packet = event
  const data = object(event.data)
  const result = object(data?.result ?? packet.result)
  let native: unknown = nonNullError(packet.error)
    ?? nonNullError(data?.error)
    ?? nonNullError(result?.error)
    ?? (errors.isError(event.data) ? event.data : undefined)

  // Tool runtime wraps individual failures in the tool_result content JSON.
  if (native === undefined && event.type === "tool_result") {
    const content = result?.content
    if (typeof content === "string") {
      try {
        const parsed = object(JSON.parse(content))
        const records = parsed?.results
        if (Array.isArray(records)) {
          const candidates: unknown[] = records
          const failed = candidates.find((entry) => object(entry)?.ok === false)
          if (failed !== undefined) native = nonNullError(object(failed)?.error) ?? failed
        }
      } catch {
        // Tool output is arbitrary text; parsing failure alone is not a tool error.
      }
    }
  }

  // Provider HTTP/SSE errors may be emitted in raw packets named "data".
  if (native === undefined && event.source === "provider" && event.type === "data"
    && typeof data?.raw === "string") {
    try {
      native = nonNullError(object(JSON.parse(data.raw))?.error)
    } catch {
      // Ignore non-JSON SSE payloads.
    }
  }

  const markedFailed = event.level >= 4
    || /(?:^|[_-])(?:error|failed|failure)(?:$|[_-])/.test(event.type.toLowerCase())
    || packet.state === "failed"
    || packet.state === "error"
    || data?.state === "failed" || data?.state === "error"
    || data?.status === "failed" || data?.status === "error"
    || data?.ok === false
    || result?.ok === false
    || result?.status === "failed" || result?.status === "error"

  if (native !== undefined) return errors.normalizeError(native, { source: event.source, operation: event.type })
  if (!markedFailed) return null
  // No original error object was supplied. Preserve the native event payload
  // verbatim as diagnostic data, without claiming an invented lower-level cause.
  return {
    source: event.source,
    operation: event.type,
    type: "event_failure",
    message: typeof data?.message === "string" ? data.message : `Event ${event.type} failed`,
    data: [{ level: event.level, payload: event.data }],
    causes: [],
  }
}
