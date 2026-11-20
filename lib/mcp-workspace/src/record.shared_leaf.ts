// @shared-leaf-reason: The public MCP manager and the independent TOML storage
// leaf must apply the same non-array, non-null record predicate before reading
// untrusted worker responses, configuration entries and native error details.
// @shared-leaf-alternatives: A call from storage into the public orchestrator
// would reverse the dependency boundary; independently duplicating this guard
// would allow different validation policy for the same MCP data envelope.
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
