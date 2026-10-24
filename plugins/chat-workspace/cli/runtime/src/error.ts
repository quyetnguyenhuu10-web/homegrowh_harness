import type { HHError } from "../../../../../package/error_contract/error.mjs"

/** Host-owned errors share the native six-field Error contract. */
export function hostError(
  operation: string, type: string, message: string,
  data: unknown[] = [], causes: HHError[] = [], source = "host_cli",
): HHError {
  return { source, operation, type, message, data, causes }
}
