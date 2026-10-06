import { normalize_error, type HHError } from "@hh/plugin-loader";
export function hostError(source: string, operation: string, type: string, message: string,
  data: unknown[] = [], causes: HHError[] = []): HHError {
  return { source, operation, type, message, data, causes };
}
export const capture = (cause: unknown, operation: string) => normalize_error(cause, { source: "host_cli", operation });
export function combined(errors: HHError[], operation: string): HHError | null {
  const unique = [...new Set(errors)];
  return unique.length === 0 ? null : unique.length === 1 ? unique[0]!
    : hostError("host_cli", operation, "cleanup_error", "Operation and cleanup failures", [], unique);
}
