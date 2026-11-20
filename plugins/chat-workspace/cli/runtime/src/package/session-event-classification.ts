import type { SessionEvent } from "./session-runner-local.contract.js";
import { isJsonObject } from "../lib/json-object.shared_leaf.js"

export function isCancelEvent(event: SessionEvent): boolean {
  return event.source === "sessions_v2" && (event.type === "cancel_started"
    || event.type === "cancel_finished" || event.type === "cancel_failed")
}

export function isCancellation(error: unknown,
  isError: (value: unknown) => value is { type: string; causes: unknown[] }): boolean {
  return isError(error) && (error.type === "cancelled"
    || error.causes.some(cause => isCancellation(cause, isError)))
}

export function activityFromEvent(event: SessionEvent): string | null {
  if (event.source === "sessions_v2" && event.type === "session_finished") return ""
  if (event.source === "sessions_v2" && event.type === "failed") return ""
  if (event.source === "sessions_v2" && (event.type === "tool_snapshot"
    || event.type === "tool_batch_snapshot" || event.type === "tool_ready")) {
    return "Đang dùng công cụ"
  }

  if (event.source !== "provider" || event.type !== "data") return null
  const data = isJsonObject(event.data) ? event.data : null
  if (data?.phase !== "request") return null
  // Native Session already resolved the provider event using model_protocol
  // selectors and the tool stream DSL. Host consumes only its semantic result.
  if (data.response === "tool") return "Đang dùng công cụ"
  if (data.response === "content") return "Đang trả lời"
  if (data.response === "reasoning") return "Đang suy nghĩ"
  return null
}

function safeUsage(value: unknown): number | null {
  if (typeof value === "bigint") {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function contextUsageFromEvent(event: SessionEvent): number | null {
  const data = isJsonObject(event.data) ? event.data : null
  if (event.source === "sessions_v2" && event.type === "context_usage") {
    return safeUsage(data?.used)
  }
  if (event.source === "session_runtime" && event.type === "command_finished"
    && data?.command === "declare_request") {
    const result = isJsonObject(data.result) ? data.result : null
    return safeUsage(result?.context_usage)
  }
  return null
}

export function refreshesTranscript(event: SessionEvent, failure: unknown): boolean {
  if (isCancelEvent(event)) return true
  if (failure !== null) return true
  if (event.source === "provider") {
    return event.type === "reasoning_snapshot"
      || event.type === "content_snapshot"
      || event.type === "summary_snapshot"
      || (event.type === "started"
        && isJsonObject(event.data) && event.data.phase === "summary")
  }
  return event.source === "sessions_v2"
    && (event.type === "tool_snapshot" || event.type === "tool_result"
      || event.type === "tool_batch_snapshot" || event.type === "tool_batch_result")
}

