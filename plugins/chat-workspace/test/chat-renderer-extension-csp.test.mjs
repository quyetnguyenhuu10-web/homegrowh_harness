import assert from "node:assert/strict"
import { createServer } from "node:http"
import { EventEmitter } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

// Bundle the authored server for Node 24: the workspace's @hh packages expose
// TypeScript sources through symlinks, which Node cannot strip in node_modules.
const require = createRequire(new URL("../../../host/desktop/package.json", import.meta.url))
const { build } = require("esbuild")
const compiled = await build({
  entryPoints: [new URL("../scripts/chat-renderer-http.mjs", import.meta.url).pathname.replace(/^\/(?=[a-z]:)/i, "")],
  platform: "node", format: "esm", bundle: true, write: false,
})
const { createChatRendererHttp } = await import("data:text/javascript;base64,"
  + Buffer.from(compiled.outputFiles[0].contents).toString("base64"))

test("Chat renderer CSP permits Host-approved loopback plugin assets without permitting remote scripts", async t => {
  const assets = await mkdtemp(join(tmpdir(), "hh-chat-csp-"))
  t.after(() => rm(assets, { recursive: true, force: true }))
  await writeFile(join(assets, "index.html"), "<!doctype html><title>Chat</title>")
  const renderer = createChatRendererHttp({ assets,
    request: async () => ({ value: null, error: null }),
    fonts: async () => false, images: async () => false })
  const listener = createServer((request, response) => {
    void renderer.handle(request, response).then(handled => {
      if (!handled) response.writeHead(404).end()
    }).catch(cause => response.destroy(cause))
  })
  await new Promise((resolve, reject) => {
    listener.once("error", reject)
    listener.listen(0, "127.0.0.1", resolve)
  })
  t.after(async () => {
    renderer.close()
    listener.closeAllConnections()
    await new Promise(resolve => listener.close(resolve))
  })
  const address = listener.address()
  const response = await fetch(`http://127.0.0.1:${address.port}/chat/index.html`)
  assert.equal(response.status, 200)
  const csp = response.headers.get("content-security-policy")
  assert.ok(csp)
  for (const directive of [
    "default-src 'none'",
    "script-src 'self' http://127.0.0.1:*",
    "style-src 'self' 'unsafe-inline' http://127.0.0.1:*",
    "img-src 'self' data: blob: http://127.0.0.1:* https:",
    "font-src 'self' data: http://127.0.0.1:*",
    "connect-src 'self' http://127.0.0.1:*",
    "object-src 'none'", "frame-src 'none'", "base-uri 'none'",
  ]) assert.ok(csp.includes(directive), `Missing required CSP directive: ${directive}`)
  assert.doesNotMatch(csp, /script-src[^;]*https:/,
    "Git panel fix must not allow arbitrary Internet JavaScript")
})

test("Chat event stream preserves consecutive tool and finalization events under ordinary Writable backpressure", async () => {
  const renderer = createChatRendererHttp({ assets: ".", request: async () => null,
    fonts: async () => false, images: async () => false })
  const socket = new EventEmitter()
  const frames = []
  let closed = false
  Object.assign(socket, {
    destroyed: false, writableEnded: false, writableLength: 1024,
    writableNeedDrain: true,
    setHeader() { return socket },
    writeHead() { return socket },
    write(value) { frames.push(value); return false },
    destroy() { closed = true; socket.destroyed = true; socket.emit("close") },
  })
  const accepted = await renderer.handle({ method: "GET", url: "/chat/events",
    headers: { host: "127.0.0.1:12345" } }, socket)
  assert.equal(accepted, true)
  renderer.event({ type: "render", change: { type: "append", items: [{ id: "tool-a" }] } })
  renderer.event({ type: "render", change: { type: "append", items: [{ id: "tool-b" }] } })
  renderer.event({ type: "send_persisted", conversationId: "c1", sendId: "s1", throughPosition: "9" })
  renderer.event({ type: "activity", activity: { conversationId: "c1", sendId: "s1", status: "completed" } })
  assert.equal(closed, false,
    "SSE write(false) must not kill a client that still has valid buffered frames")
  assert.ok(frames.some(frame => frame.includes('"id":"tool-a"')))
  assert.ok(frames.some(frame => frame.includes('"id":"tool-b"')))
  assert.ok(frames.some(frame => frame.includes('"type":"send_persisted"')))
  assert.ok(frames.some(frame => frame.includes('"status":"completed"')))
  renderer.close()
  assert.equal(closed, true)
})
