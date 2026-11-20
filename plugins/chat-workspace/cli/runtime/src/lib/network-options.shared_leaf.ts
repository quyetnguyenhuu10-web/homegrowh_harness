// @shared-leaf-reason: Both CLI access selection and the Session's native
// repo.json lease validate the same runtimev2 network allow-list. Neither
// operation owns the other's lifecycle, and neither may relax this policy.
// @shared-leaf-alternatives: Independent parsers can diverge on duplicate and
// unsupported permissions; making the lease call the access-selection leaf
// crosses the private leaf boundary and couples unrelated operations.
import type { NetworkAccess } from "./access-api.contract.js"

export function invalidNetworkOptions(message: string, path: string) {
  return {
    source: "cli_access", operation: "read_network_options",
    type: "configuration_error", message,
    data: [{ path, field: "permissions.network_access" }], causes: [],
  }
}

/** Pure policy validation shared by the UI selection and the native lease. */
export function validateNetworkAccessOptions(parsed: unknown, runtimePath: string): NetworkAccess[] {
  const isJsonObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
  if (!isJsonObject(parsed) || parsed.version !== 2)
    throw invalidNetworkOptions("runtimev2 version must be 2", runtimePath)
  const values = isJsonObject(parsed.permissions) ? parsed.permissions.network_access : undefined
  if (!Array.isArray(values) || values.length === 0) {
    throw invalidNetworkOptions("Network access options must be a nonempty array", runtimePath)
  }
  const found = new Set<NetworkAccess>()
  for (const value of values) {
    if (value !== "none" && value !== "internet_client")
      throw invalidNetworkOptions("Network access must be none or internet_client", runtimePath)
    if (found.has(value))
      throw invalidNetworkOptions("Duplicate network access option", runtimePath)
    found.add(value)
  }
  return [...found]
}
