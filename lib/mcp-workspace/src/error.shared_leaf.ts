/** MCP leaf error envelope. No dependency on Host, Plugin Loader or other libs.
 * The six-field shape is intentionally compatible with the public HHError wire.
 * Existing structured failures are returned by identity.
 */

import type { HHError } from "./error.contract.js";
export type { HHError } from "./error.contract.js";
// @shared-leaf-reason: Public MCP, TOML persistence and schema-validation leaves
// must produce the same unmodified six-field MCP validation envelope.
// @shared-leaf-alternatives: Importing validation errors from the storage leaf
// couples independent schema validation to file persistence; duplicating this
// envelope would allow the same API failure to diverge across owners.
export function mcpError(operation: string, message: string, data: unknown[] = []) {
  return { source: "desktop_mcp", operation, type: "validation_error", message, data, causes: [] }
}
export function is_hh_error(value: unknown): value is HHError {
  if (!value || typeof value !== "object") return false
  const properties = Object.getOwnPropertyDescriptors(value)
  const keys = ["source", "operation", "type", "message", "data", "causes"]
  if (Reflect.ownKeys(properties).length !== keys.length || !keys.every(name => "value" in (properties[name] ?? {}))) return false
  return keys.slice(0, 4).every(name => typeof properties[name].value === "string")
    && Array.isArray(properties.data.value) && Array.isArray(properties.causes.value)
    && properties.causes.value.every((nested: unknown) => nested !== value && is_hh_error(nested))
}
export function normalize_error(cause: unknown, context: { source: string; operation: string; data?: unknown[] }): HHError {
  if (is_hh_error(cause)) return cause
  const details: Record<string, unknown> = {}
  if (cause && typeof cause === "object") {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(cause))) {
      if (key === "cause" || key === "errors" || !("value" in descriptor)) continue
      const value: unknown = descriptor.value
      if (value === null || ["number", "boolean", "string"].includes(typeof value)) details[key] = value
      else if (typeof value === "undefined") details[key] = { value_type: "undefined" }
      else if (typeof value === "bigint") details[key] = { value_type: "bigint", value: String(value) }
      else details[key] = { value_type: typeof value }
    }
  }
  const nested: HHError[] = []
  if (cause instanceof Error && cause.cause !== undefined && cause.cause !== cause)
    nested.push(normalize_error(cause.cause, context))
  if (cause instanceof AggregateError)
    for (const item of cause.errors) if (item !== cause) nested.push(normalize_error(item, context))
  const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "Thrown value"
  const system = "errno" in details && "syscall" in details
  return { source: context.source, operation: context.operation,
    type: cause instanceof SyntaxError ? "protocol_error" : system ? "system_error" : cause instanceof AggregateError ? "aggregate_error" : "exception",
    message, data: [details, ...(context.data ?? [])], causes: nested }
}
