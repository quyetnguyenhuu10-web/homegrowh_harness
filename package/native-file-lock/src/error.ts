import type { FileLockError } from "./types.js"
export const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export function isFileLockError(value: unknown, visiting = new Set<unknown>()): value is FileLockError {
  if (!object(value) || visiting.has(value)) return false
  if (Object.keys(value).length !== 6 || !["source", "operation", "type", "message"].every(k => typeof value[k] === "string")
    || !Array.isArray(value.data) || !Array.isArray(value.causes)) return false
  visiting.add(value)
  const valid = value.causes.every(cause => isFileLockError(cause, visiting))
  visiting.delete(value)
  return valid
}
export function failure(source: string, operation: string, type: string, message: string,
  data: unknown[] = [], causes: FileLockError[] = []): FileLockError {
  return { source, operation, type, message, data: [...data, { stack: new Error(message).stack }], causes }
}
export function capture(cause: unknown, source: string, operation: string, data: unknown[] = [], seen = new Set<unknown>()): FileLockError {
  if (isFileLockError(cause)) return cause
  if (seen.has(cause)) return failure(source, operation, "dependency_error", "Cyclic exception cause", data)
  seen.add(cause)
  const facts: Record<string, unknown> = {}
  const causes: FileLockError[] = []
  if (object(cause)) {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(cause))) {
      if (!("value" in descriptor)) continue // Never execute diagnostic accessors.
      if (key === "cause") causes.push(capture(descriptor.value, source, operation, [], seen))
      else if (key === "errors" && Array.isArray(descriptor.value))
        causes.push(...descriptor.value.map(value => capture(value, source, operation, [], seen)))
      else facts[key] = descriptor.value
    }
    if (cause instanceof Error) facts.name = cause.name
  } else facts.value = cause
  seen.delete(cause)
  return { source, operation, type: "dependency_error", message: typeof facts.message === "string" ? facts.message : "Native client operation failed",
    data: [...data, facts], causes }
}
