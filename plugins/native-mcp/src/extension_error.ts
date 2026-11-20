import type { ManagerError } from "./extension_error.contract.ts"
export function managerError(operation: string, cause: unknown): ManagerError {
  if (cause && typeof cause === "object" && "source" in cause && "operation" in cause && "type" in cause && "message" in cause && "data" in cause && "causes" in cause)
    return cause as ManagerError
  if (cause instanceof Error) {
    const native = Object.fromEntries(["code", "errno", "syscall", "path"].filter(key => key in cause).map(key => [key, Reflect.get(cause, key)]))
    return { source: "native_mcp_extension", operation, type: cause.name, message: cause.message,
      data: Object.keys(native).length ? [native] : [], causes: "cause" in cause ? [managerError(operation, cause.cause)] : [] }
  }
  return { source: "native_mcp_extension", operation, type: "execution_error", message: String(cause), data: [], causes: [] }
}
