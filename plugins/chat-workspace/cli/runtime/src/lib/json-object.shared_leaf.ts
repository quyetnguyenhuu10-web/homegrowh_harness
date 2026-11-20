/** @shared-leaf-reason: The stateless JSON object predicate is used by independent request and event parsers at their respective untrusted-input boundaries. */
/** @shared-leaf-alternatives: Relocating all input validation into a Public orchestrator would move each parser's boundary and error timing; duplicating the check would create divergent validation rules. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
