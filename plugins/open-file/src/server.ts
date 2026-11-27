import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { extname, resolve, sep } from "node:path"
import type { AddressInfo } from "node:net"
import type { ServerResponse } from "node:http"
import type { FilePanelServer } from "./server.contract.js";


export type { FilePanelServer } from "./server.contract.js";

/** Private Open File transport; Host never handles repository content. */
export async function openFilePanelServer(
  assets: string,
  dispatch: (operation: string, args: Record<string, unknown>) => Promise<unknown>,
  rendererOrigin: string | undefined,
  resolveFileIcon: (name: string, directory: boolean, expanded: boolean) => string,
  normalizeError: (reason: unknown, context: { source: string; operation: string }) => unknown,
): Promise<FilePanelServer> {
  const token = randomBytes(32).toString("hex")
  const prefix = `/${token}/`
  const contentTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
    ".woff": "font/woff", ".ttf": "font/ttf", ".woff2": "font/woff2", ".json": "application/json; charset=utf-8",
  }
  const repositoryStreams = new Set<ServerResponse>()
  const server = createServer((request, response) => {
    const origin = request.headers.origin
    if (rendererOrigin && origin === rendererOrigin) {
      response.setHeader("Access-Control-Allow-Origin", rendererOrigin)
      response.setHeader("Vary", "Origin")
    }
    const send = (status: number, body: string, mime = "application/json; charset=utf-8") => {
      response.writeHead(status, { "Content-Type": mime, "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" })
      response.end(body)
    }
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (!url.pathname.startsWith(prefix)) { send(404, "Not found", "text/plain"); return }
      const relativePath = url.pathname.slice(prefix.length)
      if (request.method === "GET" && relativePath === "repository-events") {
        if (request.headers["sec-fetch-site"] !== "same-origin" || (origin !== undefined && origin !== rendererOrigin)) { send(403,"Forbidden","text/plain"); return }
        response.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"})
        response.write("data: changed\n\n")
        repositoryStreams.add(response)
        response.on("close",()=>{repositoryStreams.delete(response)})
        return
      }
      if (relativePath === "api" && request.method === "OPTIONS") {
        if (!rendererOrigin || origin !== rendererOrigin ||
          request.headers["access-control-request-method"] !== "POST") {
          send(403, "Forbidden", "text/plain"); return
        }
        response.setHeader("Access-Control-Allow-Methods", "POST")
        response.setHeader("Access-Control-Allow-Headers", "content-type")
        send(204, "")
        return
      }
      if (request.method === "POST" && relativePath === "api") {
        if (origin !== undefined && origin !== rendererOrigin &&
          origin !== `http://127.0.0.1:${(server.address() as AddressInfo).port}`) {
          send(403, "Forbidden", "text/plain"); return
        }
        if (!request.headers["content-type"]?.startsWith("application/json")) {
          send(415, "Unsupported Media Type", "text/plain"); return
        }
        const data: Buffer[] = []
        let length = 0
        for await (const chunk of request) {
          const bytes = Buffer.from(chunk as Uint8Array)
          length += bytes.length
          if (length > 1024 * 1024) { send(413, "Request too large", "text/plain"); return }
          data.push(bytes)
        }
        const input: unknown = JSON.parse(Buffer.concat(data).toString("utf8"))
        if (typeof input !== "object" || input === null || Array.isArray(input)
          || !("operation" in input) || typeof input.operation !== "string" || !input.operation
          || !("args" in input) || typeof input.args !== "object" || input.args === null
          || Array.isArray(input.args)) { send(400, "Invalid request", "text/plain"); return }
        const value = await dispatch(input.operation, input.args as Record<string, unknown>)
        send(200, JSON.stringify({ value, error: null }))
        return
      }
      if (request.method !== "GET" || !relativePath || relativePath === "api"
        || relativePath.includes("\\") || relativePath.split("/").some(part => part === ".." || part === ".")) {
        send(404, "Not found", "text/plain"); return
      }
      // Only vendored icon artwork; name chooses an icon, never a filesystem path or remote URL.
      if (relativePath === "file-icon.svg") {
        const name = (url.searchParams.get("name") ?? "").slice(0, 256)
        const data = resolveFileIcon(name, false, false)
        send(200, decodeURIComponent(data.slice(data.indexOf(",") + 1)), "image/svg+xml")
        return
      }
      const file = resolve(assets, relativePath)
      if (!file.startsWith(assets + sep)) { send(404, "Not found", "text/plain"); return }
      const body = await readFile(file)
      response.writeHead(200, { "Content-Type": contentTypes[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'" })
      response.end(body)
    })().catch(reason => {
      const error = normalizeError(reason, { source: "open-file", operation: "panel_transport" })
      if (!response.headersSent) send(500, JSON.stringify({ value: null, error }))
      else response.destroy()
    })
  })
  try {
    await new Promise<void>((done, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); done() })
    })
  } catch (cause) { server.close(); throw cause }
  const address = server.address() as AddressInfo
  if (rendererOrigin === "self") rendererOrigin = "http://127.0.0.1:" + address.port
  return {
    url: `http://127.0.0.1:${address.port}${prefix}panel.html`,
    repositoryChanged() { for (const stream of repositoryStreams) stream.write("data: changed\n\n") },
    close: () => new Promise<void>((done, reject) => {
      for (const stream of repositoryStreams) stream.end()
      repositoryStreams.clear()
      server.close(error => error ? reject(error) : done())
      server.closeAllConnections()
    }),
  }
}

