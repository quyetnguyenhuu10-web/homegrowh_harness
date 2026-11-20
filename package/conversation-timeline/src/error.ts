import type { TimelineError } from "./types.js"
export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export function failure(operation: string, message: string, data: unknown[] = [], type = "validation_error"): TimelineError {
  return { source: "conversation_timeline", operation, type, message,
    data: [...data, { stack: new Error(message).stack }], causes: [] }
}
export function captured(operation: string, cause: unknown): TimelineError {
  if (object(cause) && ["source", "operation", "type", "message"].every(key => typeof cause[key] === "string")
    && Array.isArray(cause.data) && Array.isArray(cause.causes)) return cause as TimelineError
  return { source: "conversation_timeline", operation, type: "dependency_error",
    message: cause instanceof Error ? cause.message : "Caller operation failed",
    data: [cause instanceof Error ? { name: cause.name, stack: cause.stack,
      ...("code" in cause ? { code: cause.code } : {}) } : { value: cause }], causes: [] }
}
export function call<T>(operation: string, work: () => T): T {
  try { return work() } catch (cause) { throw captured(operation, cause) }
}
export function copyValue<T>(value: T, copy?: (value: T) => T): T {
  return call("copy", () => {
    if (copy) return copy(value)
    const clone = (globalThis as unknown as { structuredClone?: <V>(value: V) => V }).structuredClone
    if (!clone) throw failure("copy", "Provide a copier when structuredClone is unavailable")
    return clone(value)
  })
}
export function identity(value: string, operation: string): void {
  if (typeof value !== "string" || !value) throw failure(operation, "Identity must be a nonempty string")
}
export function timestamp(value: number, operation: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw failure(operation, "Timestamp must be a nonnegative safe integer")
}
