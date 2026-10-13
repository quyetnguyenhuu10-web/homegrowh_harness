import { resolve } from "node:path"
const root = resolve(import.meta.dir, "..")
await import("./build.ts")
const server = Bun.serve({
  port: 3092,
  fetch(request) {
    const path = new URL(request.url).pathname
    const name = path === "/" ? "index.html" : path.slice(1)
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return new Response("Not found", { status: 404 })
    return new Response(Bun.file(resolve(root, "dist", name)))
  },
})
console.log("Preview:", server.url)
