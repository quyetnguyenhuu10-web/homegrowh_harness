import type { SessionEvent } from "./session-runner.js"
import { is_hh_error, normalize_error } from "@hh/plugin-loader"

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function nonNullError(value: unknown): unknown | undefined {
  return value === null || value === undefined || value === false ? undefined : value
}

/** Recognize failure facts independently of the EventPort event's type name. */
export function sessionEventFailure(event: SessionEvent): unknown | null {
  const packet = event as SessionEvent & { error?: unknown; result?: unknown; state?: string }
  const data = object(event.data)
  const result = object(data?.result ?? packet.result)
  let native: unknown = nonNullError(packet.error)
    ?? nonNullError(data?.error)
    ?? nonNullError(result?.error)
    ?? (is_hh_error(event.data) ? event.data : undefined)

  // Tool runtime wraps individual failures in the tool_result content JSON.
  if (native === undefined && event.type === "tool_result") {
    const content = result?.content
    if (typeof content === "string") {
      try {
        const parsed = object(JSON.parse(content))
        const records = parsed?.results
        if (Array.isArray(records)) {
          const failed = records.find((entry) => object(entry)?.ok === false)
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

  if (native instanceof Error) {
    return normalize_error(native, { source: event.source, operation: event.type })
  }
  if (native !== undefined) return native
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
