import { is_hh_error, normalize_error, type HHError } from "@hh/plugin-loader"

/** Host-owned errors share the native six-field Error contract. */
export function hostError(
  operation: string, type: string, message: string,
  data: unknown[] = [], causes: HHError[] = [], source = "host_cli",
): HHError {
  return { source, operation, type, message, data, causes }
}

/** Only add a new layer when it contributes meaningful operation context. */
export function hostDependencyError(
  cause: unknown, operation: string, message: string, data: unknown[] = [],
): HHError {
  const original = is_hh_error(cause)
    ? cause : normalize_error(cause, { source: "host_cli", operation })
  return hostError(operation, "dependency_error", message, data, [original])
}
