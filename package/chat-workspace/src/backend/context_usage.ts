import type { SessionEvent } from "../../internal/session/dist/session.public.js"
import type { ContextUsage } from "../protocol.public.js"
import { object } from "../protocol.public.js"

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
export function contextUsageFromEvent(event: SessionEvent): ContextUsage | null {
  if (event.source === "sessions_v2" && event.type === "context_usage") {
    if (!object(event.data)) throw new TypeError("Session context_usage event has no payload")
    return { used: safeInteger(event.data.used), limit: safeInteger(event.data.limit) }
  }
  if (event.source !== "session_runtime" || event.type !== "command_finished"
    || !object(event.data) || event.data.command !== "declare_request") return null
  if (!object(event.data.result)) return null
  return { used: safeInteger(event.data.result.context_usage),
    limit: safeInteger(event.data.result.context_limit) }
}
