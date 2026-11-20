/** JSON-boundary error capture owned by this SDK, not a Host-wide normalizer.
 * The public six-field envelope is structural; no application package is loaded.
 */

import type { ToolFailure } from "./json_failure.contract.js";
export type { ToolFailure } from "./json_failure.contract.js";
const fields = ["source", "operation", "type", "message", "data", "causes"]
// Capture the intrinsic at startup rather than exposing the global dynamic
// function constructor to arbitrary tool JSON/error data. Reflect.apply calls
// the exact same native prototype method, ignoring user-defined toString.
const intrinsicFunctionSource = Object.getPrototypeOf(() => {}).toString as (this: unknown) => string
const functionSource = (value: unknown): string => Reflect.apply(intrinsicFunctionSource, value, [])
export function isToolFailure(value: unknown): value is ToolFailure {
  const active = new Set<object>()
  const check = (candidate: unknown): boolean => {
    if (typeof candidate !== "object" || candidate === null || active.has(candidate)) return false
    const properties = Object.getOwnPropertyDescriptors(candidate)
    if (Reflect.ownKeys(properties).length !== fields.length
      || !fields.every(key => properties[key] && "value" in properties[key])
      || !fields.slice(0, 4).every(key => typeof properties[key].value === "string")
      || !Array.isArray(properties.data.value) || !Array.isArray(properties.causes.value)) return false
    active.add(candidate)
    let valid = true
    for (let index = 0; index < properties.causes.value.length; index++)
      if (!check(properties.causes.value[index])) { valid = false; break }
    active.delete(candidate)
    return valid
  }
  try { return check(value) } catch { return false }
}

// Capture non-JSON metadata explicitly. Never invoke user getters or toJSON
// while reporting the exception raised by JSON.parse/JSON.stringify itself.
function captureValue(value: unknown, seen = new WeakMap<object, string>(), at = "$"): unknown {
  switch (typeof value) {
    case "undefined": return { value_type: "undefined" }
    case "bigint": return { value_type: "bigint", value: String(value) }
    case "symbol": return { value_type: "symbol", description: value.description ?? null, key: Symbol.keyFor(value) ?? null }
    case "function": return { value_type: "function", source: functionSource(value) }
    case "number": return Number.isFinite(value) ? value : { value_type: "number", value: String(value) }
    case "object": break
    default: return value
  }
  if (value === null) return null
  const previous = seen.get(value)
  if (previous !== undefined) return { $ref: previous }
  seen.set(value, at)
  const child = (item: unknown, key: string | number) => captureValue(item, seen, `${at}/${key}`)
  if (Array.isArray(value)) return Array.from(value, (item, index) => child(item, index))
  if (value instanceof Date) return { value_type: "Date", value: Number.isFinite(Date.prototype.getTime.call(value))
    ? Date.prototype.toISOString.call(value) : null }
  if (value instanceof Map) return { value_type: "Map", entries: Array.from(value.entries(), ([key, item], index) =>
    [child(key, `entries/${index}/0`), child(item, `entries/${index}/1`)]) }
  if (value instanceof Set) return { value_type: "Set", values: Array.from(value.values(), (item, index) => child(item, `values/${index}`)) }
  const result: Record<string, unknown> = {}
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value)))
    Object.defineProperty(result, key, { value: "value" in descriptor ? child(descriptor.value, key)
      : accessor(descriptor), enumerable: true, configurable: true, writable: true })
  return result
}
function accessor(descriptor: PropertyDescriptor): unknown {
  return { value_type: "accessor",
    get: descriptor.get ? functionSource(descriptor.get) : null,
    set: descriptor.set ? functionSource(descriptor.set) : null }
}

export function captureJsonFailure(value: unknown, context: { source: string; operation: string }): ToolFailure {
  const active = new WeakMap<object, string>()
  const capture = (thrown: unknown, at: string): ToolFailure => {
    if (isToolFailure(thrown)) return thrown
    const error: ToolFailure = { ...context, type: "exception",
      message: typeof thrown === "string" ? thrown : "Thrown value", data: [], causes: [] }
    const addCause = (cause: unknown, field: string) => {
      const reference = typeof cause === "object" && cause !== null ? active.get(cause) : undefined
      if (reference !== undefined) error.data.push({ field, $ref: reference })
      else error.causes.push(capture(cause, `${at}/${field}`))
    }
    try {
      if (typeof thrown === "object" && thrown !== null) active.set(thrown, at)
      if (typeof thrown !== "object" || thrown === null || Array.isArray(thrown)
        || thrown instanceof Date || thrown instanceof Map || thrown instanceof Set) {
        error.data.push(captureValue(thrown))
        return error
      }
      const properties = Object.getOwnPropertyDescriptors(thrown)
      const details: Record<string, unknown> = {}
      error.data.push(details)
      const visited = new Set<object>()
      for (let prototype: object | null = thrown; prototype !== null && !visited.has(prototype); prototype = Object.getPrototypeOf(prototype) as object | null) {
        visited.add(prototype)
        const name = Object.getOwnPropertyDescriptor(prototype, "name")
        if (name) { if ("value" in name) details.name = captureValue(name.value); break }
      }
      if (typeof properties.message?.value === "string") error.message = properties.message.value
      if (thrown instanceof SyntaxError) error.type = "protocol_error"
      else if (typeof properties.errno?.value === "number" && typeof properties.syscall?.value === "string") error.type = "system_error"
      else if (thrown instanceof AggregateError) error.type = "aggregate_error"
      for (const [key, descriptor] of Object.entries(properties)) {
        if (key === "cause" && "value" in descriptor) { addCause(descriptor.value, key); continue }
        if (key === "errors" && thrown instanceof AggregateError && Array.isArray(descriptor.value)) {
          descriptor.value.forEach((cause: unknown, index: number) => addCause(cause, `errors/${index}`))
          continue
        }
        let captured = "value" in descriptor ? captureValue(descriptor.value) : accessor(descriptor)
        if (key === "stack" && thrown instanceof Error && descriptor.get
          && functionSource(descriptor.get).includes("[native code]")) {
          try { captured = captureValue(Reflect.apply(descriptor.get, thrown, [])) }
          catch (cause) { addCause(cause, "stack") }
        }
        Object.defineProperty(details, key, { value: captured, enumerable: true, configurable: true, writable: true })
      }
    } catch (cause) {
      error.data.unshift({ value_type: typeof thrown, api: "capture_error_metadata" })
      addCause(cause, "metadata")
    } finally {
      if (typeof thrown === "object" && thrown !== null) active.delete(thrown)
    }
    return error
  }
  return capture(value, "$")
}
