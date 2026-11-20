/**
 * @shared-leaf-reason: This stateless JSON object predicate has four independent consumers in canonical event, normalized history, vendor replay and tool-result validation; it owns no DB state or policy.
 * @shared-leaf-alternatives: Duplicating the guard in each consumer risks divergent null and array semantics; injecting it from a Public API would add unnecessary stateful coupling.
 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
