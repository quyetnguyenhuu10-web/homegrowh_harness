/** Chat-owned loopback API for Desktop Host model registration and Chat-owned
 * commands. Root does not dispatch these commands to a Workspace RPC. */
import { createServer } from "node:http"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { isRequest } from "@hh/desktop-protocol"

const methods = new Set(["models_reserve", "models_register", "models_unregister", "models_refresh"])
const fault = (operation, message) => ({
  source: "chat_workspace", operation, type: "protocol_error", message, data: [], causes: [],
})

export async function openChatHostModelHttp({ dispatch, dispatchWorkspace, renderer, port: listenPort = 0 }) {
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535)
    throw fault("host_models", "Chat requires a valid local listener port")
  const server = createServer(async (req, res) => {
    const reply = (status, result) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
      res.end(JSON.stringify(result))
    }
    const deny = (status, operation, message) =>
      reply(status, { value: null, error: fault(operation, message) })
    try {
      const port = server.address()
      if (!port || typeof port !== "object"
        || req.socket.remoteAddress !== "127.0.0.1"
        || req.socket.localAddress !== "127.0.0.1"
        || req.headers.host !== `127.0.0.1:${port.port}`) {
        deny(404, "host_models", "Unknown Chat Host endpoint")
        return
      }
      if (renderer && await renderer.handle(req, res)) return
      if (req.method !== "POST" || !["/v1/models", "/v1/chat/requests"].includes(req.url)) {
        deny(404, "host_models", "Unknown Chat Host endpoint")
        return
      }
      // These privileged endpoints accept trusted local Node/Electron Main
      // clients only, never an ordinary web fetch from a renderer/browser.
      // There is no user-configured token or environment enable switch.
      if (req.headers.origin !== undefined || req.headers.referer !== undefined
        || req.headers["sec-fetch-site"] !== undefined) {
        deny(403, "host_authorize", "Chat control is restricted to local host processes")
        return
      }
      const workspace = req.url === "/v1/chat/requests"
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
        deny(415, workspace ? "chat_request" : "host_models", "Expected JSON command")
        return
      }
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 16 * 1024 * 1024) {
          deny(413, workspace ? "chat_request" : "host_models", "Chat command exceeds 16 MiB")
          return
        }
        chunks.push(chunk)
      }
      const packet = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      if (!packet || typeof packet !== "object" || Array.isArray(packet)
        || Object.keys(packet).length !== 1 || !packet.request
        || typeof packet.request !== "object"
        || (!workspace && !methods.has(packet.request.method))
        || (workspace && packet.request.method === "shutdown")
        || !isRequest(packet.request)) {
        deny(400, workspace ? "chat_request" : "host_models", "Invalid Desktop Host command")
        return
      }
      try {
        if (workspace && typeof dispatchWorkspace !== "function") {
          deny(503, "chat_request", "Chat Workspace command handler is not ready")
          return
        }
        reply(200, { value: await (workspace
          ? dispatchWorkspace(packet.request) : dispatch(packet.request)), error: null })
      } catch (cause) {
        reply(200, { value: null, error: is_hh_error(cause) ? cause
          : normalize_error(cause, { source: "chat_workspace", operation: packet.request.method }) })
      }
    } catch (cause) {
      if (!res.headersSent) reply(400, { value: null, error: is_hh_error(cause) ? cause
        : normalize_error(cause, { source: "chat_workspace", operation: "host_models_http" }) })
      else res.destroy()
    }
  })
  await new Promise((done, fail) => {
    server.once("error", fail)
    server.listen(listenPort, "127.0.0.1", done)
  })
  const address = server.address()
  if (!address || typeof address !== "object") throw fault("host_models", "Chat Host listener is unavailable")
  return {
    url: `http://127.0.0.1:${address.port}/v1/models`,
    async close() {
      renderer?.close()
      server.closeAllConnections()
      await new Promise(done => server.close(done))
    },
  }
}
