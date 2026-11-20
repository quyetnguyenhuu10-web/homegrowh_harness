/**
 * @shared-leaf-reason: Two independent read-only projections of native
 * Session events need the same guard before reading untrusted event payloads.
 * This is intentionally scoped to Session event data; it does not validate
 * Desktop UI requests, invoke the Host, or own any session state.
 * @shared-leaf-alternatives: Importing Desktop's Public request/renderer
 * implementation into these native-history leaves gives them a dependency on
 * unrelated UI/Host composition. Two separate copies could diverge when
 * malformed array or null payloads arrive during recovery.
 */
export function sessionEventRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
