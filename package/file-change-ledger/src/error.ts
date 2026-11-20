import type { LedgerError } from "./types.js"
export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export function failure(operation: string, message: string, data: unknown[] = [], type = "validation_error", causes: LedgerError[] = []): LedgerError {
  return { source: "file_change_ledger", operation, type, message,
    data: [...data, { stack: new Error(message).stack }], causes }
}
export function nonempty(value: unknown, operation: string): asserts value is string {
  if (typeof value !== "string" || !value) throw failure(operation, "Identity must be a nonempty string")
}
export function errorEnvelope(value: unknown): value is LedgerError {
  return object(value) && Object.keys(value).length === 6 && ["source", "operation", "type", "message"].every(key => typeof value[key] === "string")
    && Array.isArray(value.data) && Array.isArray(value.causes)
}
