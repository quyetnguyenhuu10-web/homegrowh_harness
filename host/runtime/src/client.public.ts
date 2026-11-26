import { error, object } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import type { Result } from "@hh/desktop-protocol/types"
import type { WorkspaceLaunch } from "./desktop_host.workspace_runtime.contract.js"

/** Stateless HTTP capability consumer. Every operation is an explicit finite
 * request. There is no attachment, unsolicited delivery, replay, or liveness
 * dependency between the application and this service. */
export function createRemoteHostRuntime(endpoint: string, token: string) {
  const url = new URL(endpoint)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/v1/host/request"
    || url.username || url.password || url.search || url.hash || !/^[0-9a-f]{64}$/.test(token))
    throw error("host_control", "Invalid Host Runtime endpoint or grant")
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
  const abort = new AbortController()
  let closed = false
  async function request(input: Record<string, unknown>): Promise<Result> {
    if (closed) throw error("host_control", "Host Runtime client is closed")
    const response = await fetch(url, { method: "POST", headers,
      body: JSON.stringify(input), redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]) })
    const packet: unknown = await response.json()
    if (!object(packet) || !("value" in packet) || !("error" in packet) || (!response.ok && packet.error === null))
      throw error("host_control", "Invalid Host Runtime receipt", [{ status: response.status }])
    return packet as Result
  }
  async function value(input: Record<string, unknown>) {
    const receipt = await request(input)
    if (receipt.error !== null) throw receipt.error
    return receipt.value
  }
  async function safe(input: Record<string, unknown>): Promise<Result> {
    try { return await request(input) }
    catch (cause) { return { value: null, error: normalize_error(cause, { source: "desktop", operation: "host_control" }) } }
  }
  async function close() {
    // Local cancellation only. The caller explicitly requests resource cleanup
    // when appropriate; transport closure is never a business operation.
    if (closed) return
    closed = true
    abort.abort()
  }
  return {
    async start() {
      const entry = await value({ method: "entry" })
      if (!object(entry) || typeof entry.url !== "string" || !object(entry.entry)) throw error("host_control", "Missing Workspace entry")
      return { ...entry, close } as WorkspaceLaunch
    },
    close,
    chatRequest: (input: unknown) => safe({ method: "chat_request", request: input }),
    extensionCommand: (input: unknown) => safe({ method: "extension_command", request: input }),
    setLifecycle: async (extensionId: unknown, switchLifecycle: unknown) => { await value({ method: "set_lifecycle", extensionId, switchLifecycle }) },
    resetPanels: async () => { await value({ method: "reset_panels" }) },
  }
}
