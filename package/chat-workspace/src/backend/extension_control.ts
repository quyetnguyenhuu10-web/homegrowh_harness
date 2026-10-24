import { normalize_error } from "@hh/error-contract"
import { error, object } from "../protocol.public.js"
import type { ExtensionControlRequest } from "../../internal/session/src/session.types.js"

/** Only the Electron Host issues this capability to its Chat Workspace child.
 * Never proxy it through a renderer-accessible endpoint or use model-provided URLs.
 */
export async function extensionControl(request: ExtensionControlRequest, signal: AbortSignal): Promise<unknown> {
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
    throw normalize_error(body.error, { source: "desktop", operation: request.method })
  return body.value
}
