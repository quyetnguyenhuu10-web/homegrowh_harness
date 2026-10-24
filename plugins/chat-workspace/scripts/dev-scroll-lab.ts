import { extname, resolve } from "node:path"
import { readFile } from "node:fs/promises"

// Isolated preview of the *production renderer* with demo-only scroll profiling.
// This server deliberately does not rebuild or modify the desktop app.
const dist = resolve(import.meta.dir, "../dist")
const mime: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml" }
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 3097,
  async fetch(request) {
    const name = new URL(request.url).pathname.slice(1) || "index.html"
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return new Response("Not found", { status: 404 })
    // Read each request afresh. Bun.file can keep a stale mapped asset when the
    // demo is rebuilt under the same output name during an active preview.
    let bytes: Buffer
    try { bytes = await readFile(resolve(dist, name)) }
    catch { return new Response("Not found", { status: 404 }) }
    return new Response(bytes, { headers: { "Cache-Control": "no-store", "Content-Type": mime[extname(name)] ?? "application/octet-stream" } })
  },
})
console.log(`4,000-row scroll lab: ${server.url}?demo=scroll-stress`)
