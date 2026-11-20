/** Only the Electron Host issues this capability to its Chat Workspace child.
 * Never proxy it through a renderer-accessible endpoint or use model-provided URLs.
 */
export async function extensionControl(request: unknown, signal: AbortSignal,
  port: {
    error(operation: string, message: string, data?: unknown[]): unknown
    object(value: unknown): value is Record<string, unknown>
    normalizeError(cause: unknown, context: { source: string; operation: string; data?: unknown[] }): unknown
  }): Promise<unknown> {
  const { error, object, normalizeError } = port
  // The Host-control adapter is a trust boundary, not a reader of the internal
  // Session implementation's type declarations. Validate the operation and
  // owner identity before constructing its narrow authenticated wire payload.
  if (!object(request) || typeof request.conversationId !== "string" || !request.conversationId
    || (request.method !== "list" && request.method !== "deploy" && request.method !== "open")
    || (request.method === "deploy" && (typeof request.extensionId !== "string" || !request.extensionId
      || typeof request.install !== "boolean"))
    || (request.method === "open" && (typeof request.extensionId !== "string" || !request.extensionId)))
    throw error("extension_control", "Invalid trusted extension control request")
  const endpoint = process.env.HH_DESKTOP_EXTENSION_CONTROL_URL
  const secret = process.env.HH_DESKTOP_EXTENSION_CONTROL_SECRET
  if (!endpoint || !secret || !/^[a-f0-9]{64}$/.test(secret))
    throw error("extension_control", "Desktop Host extension control is unavailable")
  const url = new URL(endpoint)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1"
    || !url.port || url.username || url.password || url.search || url.hash
    || url.pathname !== "/extension-control")
    throw error("extension_control", "Unsafe Host extension control endpoint")
  // Conversation ID is an in-process authorization/ownership check for the
  // agent Send; only a panel OPEN actually needs the selected conversation
  // identity across the Host control wire. list/deploy intentionally reject
  // extra fields on the Host.
  const wire = request.method === "list" ? { method: "list" }
    : request.method === "deploy"
      ? { method: "deploy", extensionId: request.extensionId, install: request.install }
      : { method: "open", extensionId: request.extensionId, conversationId: request.conversationId }
  const response = await fetch(url, {
    method: "POST",
    headers: { "Authorization": `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify(wire),
    signal,
  })
  if (!response.ok) throw error("extension_control", `Host returned HTTP ${response.status}`)
  const body: unknown = await response.json()
  if (!object(body) || !("value" in body) || !("error" in body))
    throw error("extension_control", "Invalid Host response")
  if (body.error !== null)
    throw normalizeError(body.error, { source: "desktop", operation: request.method })
  return body.value
}
