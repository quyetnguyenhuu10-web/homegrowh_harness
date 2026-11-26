import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { timingSafeEqual } from "node:crypto"
import { normalize_error } from "@hh/error-contract"
import { error, object } from "@hh/desktop-protocol"
import type { Result } from "@hh/desktop-protocol/types"
import type { HostRuntime } from "./runtime.public.js"

const MAX_BODY = 16 * 1024 * 1024
const failure = (cause: unknown, operation = "host_control"): Result => ({ value: null,
  error: normalize_error(cause, { source: "desktop", operation }) })
const reply = (res: ServerResponse, status: number, result: Result) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
  res.end(JSON.stringify(result))
}
async function body(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw error("host_control", "Expected JSON")
  const chunks: Buffer[] = []; let length = 0
  for await (const part of req) {
    const chunk = Buffer.from(part); length += chunk.length
    if (length > MAX_BODY) throw error("host_control", "Request exceeds size limit")
    chunks.push(chunk)
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks, length).toString("utf8"))
  if (!object(value)) throw error("host_control", "Invalid request envelope")
  return value
}

/** Private, finite Host-to-Host HTTP API. Each request carries its own grant;
 * the caller owns presentation and no renderer lifecycle is tracked here. */
export async function openHostControl(runtime: HostRuntime, token: string, webToken?: string) {
  if (!/^[0-9a-f]{64}$/.test(token)) throw error("host_control", "Invalid Host Runtime grant")
  if (webToken !== undefined && (!/^[0-9a-f]{64}$/.test(webToken) || webToken === token)) throw error("host_control", "Invalid Web Host grant")
  const workspace = await runtime.start()
  const grant = (req: IncomingMessage) => {
    if (req.headers.origin || req.headers.referer || req.headers["sec-fetch-site"]) return null
    const candidate = Buffer.from(req.headers.authorization ?? "")
    const matches = (secret: string) => { const expected = Buffer.from(`Bearer ${secret}`); return candidate.length === expected.length && timingSafeEqual(candidate, expected) }
    return matches(token) ? "desktop" : webToken && matches(webToken) ? "web" : null
  }
  const server = createServer(async (req, res) => {
    try {
      const scope = grant(req)
      if (!scope || (scope === "web" && (req.method !== "POST" || req.url !== "/v1/host/request"))) { reply(res, 403, failure(error("host_control", "Unauthorized Host client"))); return }
      if (req.method !== "POST" || req.url !== "/v1/host/request") {
        reply(res, 404, failure(error("host_control", "Unknown endpoint"))); return
      }
      const input = await body(req)
      if (scope === "web" && input.method !== "web_vendor_create") { reply(res, 403, failure(error("host_control", "Operation is outside Web Host grant"))); return }
      let result: Result
      switch (input.method) {
        case "entry": result = { value: { url: workspace.url, entry: workspace.entry }, error: null }; break
        case "chat_request": result = await runtime.chatRequest(input.request); break
        case "extension_command": result = await runtime.extensionCommand(input.request); break
        case "set_lifecycle":
          runtime.setLifecycle(input.extensionId, input.switchLifecycle); result = { value: true, error: null }; break
        case "reset_panels":
          await runtime.resetPanels(); result = { value: true, error: null }; break
        case "web_vendor_create": {
          // The browser gateway can request this specific user action, never
          // pass through arbitrary privileged Workspace or extension methods.
          if (!["codex-gateway", "antigravity"].includes(String(input.extensionId)) || typeof input.repositoryPath !== "string")
            throw error("vendor_conversation", "Invalid vendor creation request")
          const created = await runtime.extensionCommand({ method: "vendor_conversation", action: "create",
            extensionId: input.extensionId, repositoryPath: input.repositoryPath })
          if (created.error !== null) { result = created; break }
          if (!object(created.value) || typeof created.value.conversationId !== "string") throw error("vendor_conversation", "Invalid creation receipt")
          result = await runtime.extensionCommand({ method: "vendor_conversation", action: "authorize",
            extensionId: input.extensionId, conversationId: created.value.conversationId })
          break
        }
        default: throw error("host_control", "Unknown Host operation")
      }
      reply(res, 200, result)
    } catch (cause) { if (!res.headersSent) reply(res, 400, failure(cause)); else res.destroy() }
  })
  server.headersTimeout = 15000; server.requestTimeout = 30000
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve() }) })
  const address = server.address()
  if (!address || typeof address === "string") throw error("host_control", "No control port allocated")
  return { url: `http://127.0.0.1:${address.port}/v1/host/request`, async close() {
    await new Promise<void>((resolve, reject) => server.close(cause => cause ? reject(cause) : resolve()))
  } }
}
