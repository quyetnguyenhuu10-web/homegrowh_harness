import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { extname, resolve } from "node:path"

/** @shared-leaf-reason: Every preview CLI entry (MCP, production web, scroll
 * lab and standard dev) must use the identical real loopback-only, path-safe
 * HTTP server. This module owns the single implementation; independent script
 * entries import the one shared owner without importing each other.
 * @shared-leaf-alternatives: Duplicate ad-hoc listeners would diverge on
 * traversal rejection, MIME policy and cache behavior. */

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
}

/** Local-only preview server. Preview assets are never served from arbitrary
 * repository paths, and responses are not cached across rebuilds.
 */
export async function servePreview(directory: string, port: number): Promise<string> {
  const root = resolve(directory)
  const server = createServer((request, response) => {
    void (async () => {
      let segments: string[]
      try {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
        segments = decodeURIComponent(pathname).split("/").filter(Boolean)
      } catch {
        response.writeHead(400).end("Bad Request")
        return
      }
      if (!segments.length) segments = ["index.html"]
      if (segments.some(part => part === "." || part === ".." || !/^[\w.-]+$/.test(part))) {
        response.writeHead(404).end("Not found")
        return
      }
      let bytes
      try { bytes = await readFile(resolve(root, ...segments)) }
      catch { response.writeHead(404).end("Not found"); return }
      response.writeHead(200, {
        "Content-Type": mime[extname(segments.at(-1))] || "application/octet-stream",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      })
      response.end(bytes)
    })().catch(cause => {
      if (!response.headersSent) response.writeHead(500).end("Preview error")
      else response.destroy(cause)
    })
  })
  await new Promise<void>((done, fail) => {
    server.once("error", fail)
    server.listen(port, "127.0.0.1", () => { server.off("error", fail); done() })
  })
  return `http://127.0.0.1:${port}/`
}
