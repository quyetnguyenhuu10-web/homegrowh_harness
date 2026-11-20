/** @shared-leaf-reason: The executable Host and the independent Chat orchestrator both format diagnostic values. Formatting is a pure, failure-safe conversion that needs neither runtime session nor UI lifecycle state. */
/** @shared-leaf-alternatives: Duplicating serialization would risk diverging handling of bigint, nested native HHError causes and circular objects; passing a formatter through Hub/Session composition would add unnecessary callback state. */
/** Format an error for diagnostics without discarding structured HHError fields. */
export function formatHostError(error: unknown): string {
  try {
    const seen = new WeakSet<object>()
    const serialized = JSON.stringify(error, (_key, value: unknown) => {
      if (typeof value === "bigint") return value.toString()
      if (value instanceof Error) {
        return {
          name: value.name,
          message: value.message,
          stack: value.stack,
          cause: value.cause,
          ...Object.fromEntries(Object.entries(value)),
        }
      }
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) return "[Circular reference]"
        seen.add(value)
      }
      return value
    }, 2)
    if (serialized !== undefined) return serialized
  } catch {
    // Do not throw from an error reporter.
  }
  return error instanceof Error ? error.stack ?? error.message : String(error)
}
