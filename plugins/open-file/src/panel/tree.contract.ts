/** The directory tree consumes only a request/response capability; it must not
 * own the fetch transport, abort controller, or the Host's tab client lifetime. */
export type FileTreeClient = {
  invoke<T>(operation: string, args?: Record<string, unknown>): Promise<T>
}
