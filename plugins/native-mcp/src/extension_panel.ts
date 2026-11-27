import { createServer, type Server } from "node:http"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import type { ManagerError } from "./extension_error.contract.ts"

type Panel = { server: Server; url: string }
type Ports = { assets: URL; command(action: string, input: Record<string, unknown>): Promise<unknown>; error(operation: string, cause: unknown): ManagerError }
const assets: Record<string, string> = { "panel.html": "text/html", "embedded.js": "text/javascript", "embedded.css": "text/css" }
const actions = new Set(["status", "enable", "disable", "add", "remove", "select"])
/** Per-instance capability URL and exact Origin guard. No filesystem or process
 * commands are accepted from HTTP except the Public manager's bounded operations. */
export async function openManagerPanel(rendererOrigin: string, ports: Ports): Promise<Panel> {
  if (rendererOrigin !== "self" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin)) throw new TypeError("Invalid renderer origin")
  const files = new Map(await Promise.all(Object.keys(assets).map(async name => [name, await readFile(new URL(name, ports.assets))] as const)))
  const prefix = "/" + randomBytes(32).toString("hex") + "/"
  const server = createServer((request, response) => {
    const path = request.url?.startsWith(prefix) ? request.url.slice(prefix.length) : ""
    const reply = (status: number, result: unknown) => { response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); response.end(JSON.stringify(result)) }
    if (request.method === "GET" && Object.hasOwn(assets, path)) {
      response.writeHead(200, { "Content-Type": assets[path] + "; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": rendererOrigin, "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }); response.end(files.get(path)); return
    }
    if (path !== "command") { reply(404, null); return }
    if (request.headers.origin !== rendererOrigin) { reply(403, null); return }
    response.setHeader("Access-Control-Allow-Origin", rendererOrigin); response.setHeader("Vary", "Origin")
    if (request.method === "OPTIONS") { response.setHeader("Access-Control-Allow-Methods", "POST"); response.setHeader("Access-Control-Allow-Headers", "content-type"); reply(204, null); return }
    if (request.method !== "POST") { reply(405, null); return }
    if (!request.headers["content-type"]?.startsWith("application/json")) { reply(415, null); return }
    void (async () => {
      try {
        const chunks: Buffer[] = []; let length = 0
        for await (const chunk of request) { length += chunk.length; if (length > 32768) throw new RangeError("Command exceeds 32 KiB"); chunks.push(Buffer.from(chunk)) }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        if (!body || typeof body !== "object" || !("action" in body) || typeof body.action !== "string" || !actions.has(body.action)) throw new TypeError("Invalid command")
        const input = "input" in body ? body.input : {}
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Invalid command input")
        reply(200, { value: await ports.command(body.action, input as Record<string, unknown>), error: null })
      } catch (cause) { reply(400, { value: null, error: ports.error("panel_command", cause) }) }
    })()
  })
  server.requestTimeout = 15000; server.headersTimeout = 10000
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", () => { server.off("error", fail); done() }) })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Invalid panel address")
  if (rendererOrigin === "self") rendererOrigin = "http://127.0.0.1:" + address.port
  return { server, url: `http://127.0.0.1:${address.port}${prefix}panel.html` }
}
export async function closeManagerPanel(panel: Panel) {
  panel.server.closeAllConnections()
  await new Promise<void>((done, fail) => panel.server.close(cause => cause ? fail(cause) : done()))
}
