/** Root HTTP owns the existing bearer path and authorization; font bytes,
 * validation and metadata are handled by the separate Workspace service.
 * This adapter carries only an already-authorized request over the private
 * parent/child RPC pipe and never creates another listener or repository. */
import type { IncomingMessage, ServerResponse } from "node:http"
import { normalize_error } from "@hh/error-contract"

type FontResponse = {
  handled: boolean
  status: number
  headers: Record<string, string>
  bodyBase64: string
}

const fontEndpoint = (endpoint: string) => endpoint === "fonts" || endpoint === "font-upload"
  || /^font\/[0-9a-f]{64}$/.test(endpoint)

/** The RPC implementation is injected by the Root executable composition. */
export function createWorkspaceFontProxy(call: (operation: string, args: unknown) => Promise<unknown>) {
  return async function createAuxiliaryRoutes(_databaseRoot: string) {
    return {
      async handle(req: IncomingMessage, res: ServerResponse, endpoint: string, url: URL): Promise<boolean> {
        if (!fontEndpoint(endpoint)) return false
        try {
          // The owned font API already has an 8 MiB limit. Do not permit
          // unbounded buffering while crossing the child-process boundary.
          let bytes = 0
          const chunks: Buffer[] = []
          if (req.method === "POST") for await (const chunk of req) {
            const part = Buffer.from(chunk)
            bytes += part.length
            if (bytes > 8 * 1024 * 1024) {
              throw { source: "chat_workspace", operation: "font_upload", type: "validation_error",
                message: "Font exceeds 8 MiB", data: [], causes: [] }
            }
            chunks.push(part)
          }
          const raw = await call("fonts.http", {
            // The authenticated Root HTTP owner constructs its parsed URL
            // against 127.0.0.1 without a port. Reconstitute only the actual
            // server socket's local port, never a client-controlled Host header.
            method: req.method, endpoint,
            url: (() => {
              const port = req.socket?.localPort
              if (!Number.isInteger(port) || port === undefined || port < 1 || port > 65535)
                throw Error("Root HTTP socket has no validated local port")
              return new URL(url.pathname + url.search, `http://127.0.0.1:${port}`).href
            })(),
            ...(chunks.length ? { bodyBase64: Buffer.concat(chunks).toString("base64") } : {}),
          })
          if (!raw || typeof raw !== "object" || Array.isArray(raw))
            throw Error("Workspace font owner returned no HTTP response")
          const answer = raw as Partial<FontResponse>
          if (answer.handled !== true || typeof answer.status !== "number"
            || !Number.isInteger(answer.status)
            || answer.status < 100 || answer.status > 599
            || typeof answer.bodyBase64 !== "string" || !answer.headers
            || typeof answer.headers !== "object" || Array.isArray(answer.headers)
            || Object.values(answer.headers).some(value => typeof value !== "string"))
            throw Error("Workspace font owner returned an invalid HTTP response")
          res.writeHead(answer.status, answer.headers)
          res.end(Buffer.from(answer.bodyBase64, "base64"))
        } catch (cause) {
          req.resume()
          const error = normalize_error(cause, { source: "chat_workspace", operation: "font_proxy" })
          res.writeHead(422, { "Content-Type": "application/json", "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff" })
          res.end(JSON.stringify({ value: null, error }))
        }
        return true
      },
      async close() { /* Workspace service lifecycle owns font storage. */ },
    }
  }
}
