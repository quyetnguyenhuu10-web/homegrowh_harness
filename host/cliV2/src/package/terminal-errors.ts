import { is_hh_error, normalize_error, type HHError } from "../../../../package/error_contract/error.mjs"

export function terminalBridgeError(
  operation: string,
  type: string,
  message: string,
  data: unknown[] = [],
  causes: HHError[] = [],
): HHError {
  return { source: "terminal_bridge", operation, type, message, data, causes }
}

/** Preserve an existing native HHError, including its causal chain. */
export function normalizeTerminalError(
  cause: unknown,
  operation: string,
  endpoint: string,
): HHError {
  return normalize_error(cause, {
    source: "terminal_bridge",
    operation,
    data: [{ endpoint }],
  })
}

/** A not-yet-created resident terminal has no named pipe. It is an empty
 *  state, not an error. Do not suppress unrelated permission/IPC failures.
 */
export function isMissingTerminalRuntime(error: HHError): boolean {
  const visit = (entry: HHError): boolean => (
    entry.data.some(item => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return false
      const field = item as Record<string, unknown>
      if (field.syscall === "connect" && field.code === "ENOENT") return true
      if (field.code === 2 && entry.type === "system_error") return true
      return false
    }) || entry.causes.some(visit)
  )
  return visit(error)
}

export { is_hh_error }
