import { sessionEventRecord } from "./session_event_record.shared_leaf.js"

/** Pure projection of Session usage fields; no dependency on its runtime type. */
type ContextEvent = { source: string; type: string; data: unknown }
type ContextUsage = { used: number; limit: number }
function safeInteger(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === "bigint" && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value)
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = BigInt(value)
    if (parsed <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(parsed)
  }
  throw new TypeError("Session context usage must contain nonnegative safe integers")
}

/** Decode only the two Session-owned usage event forms, without polling or estimating. */
export function contextUsageFromEvent(event: ContextEvent): ContextUsage | null {
  if (event.source === "sessions_v2" && event.type === "context_usage") {
    if (!sessionEventRecord(event.data)) throw new TypeError("Session context_usage event has no payload")
    return { used: safeInteger(event.data.used), limit: safeInteger(event.data.limit) }
  }
  if (event.source !== "session_runtime" || event.type !== "command_finished"
    || !sessionEventRecord(event.data) || event.data.command !== "declare_request") return null
  if (!sessionEventRecord(event.data.result)) return null
  return { used: safeInteger(event.data.result.context_usage),
    limit: safeInteger(event.data.result.context_limit) }
}
