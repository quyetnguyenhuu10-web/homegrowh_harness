import assert from "node:assert/strict"
import { Readable } from "node:stream"
import { test } from "node:test"
import { createWorkspaceFontProxy } from "../src/backend/workspace_font_proxy.public.ts"

function response() {
  let status, headers, body
  return {
    writeHead(code, values) { status = code; headers = values; return this },
    end(bytes) { body = bytes === undefined ? Buffer.alloc(0) : Buffer.from(bytes); return this },
    result() { return { status, headers, body } },
  }
}
function request(method, chunks = []) {
  const stream = Readable.from(chunks)
  stream.method = method
  stream.socket = { localPort: 30001 }
  return stream
}

test("Root bearer HTTP remains owner; only authorized font endpoints proxy to Workspace", async () => {
  const seen = []
  const auxiliary = await createWorkspaceFontProxy(async (operation, args) => {
    seen.push({ operation, args })
    return { handled: true, status: 200, headers: { "Content-Type": "font/woff2" },
      bodyBase64: Buffer.from("font-binary").toString("base64") }
  })("unused-root-database")
  const ignored = response()
  assert.equal(await auxiliary.handle(request("GET"), ignored, "api",
    new URL("http://127.0.0.1:30001/ab/fonts")), false)
  assert.equal(seen.length, 0)
  const id = "a".repeat(64)
  const font = response()
  assert.equal(await auxiliary.handle(request("GET"), font, `font/${id}`,
    new URL(`http://127.0.0.1:30001/ab/font/${id}`)), true)
  assert.equal(font.result().status, 200)
  assert.equal(font.result().headers["Content-Type"], "font/woff2")
  assert.equal(font.result().body.toString(), "font-binary")
  assert.equal(seen[0].operation, "fonts.http")
  assert.deepEqual(seen[0].args, {
    method: "GET", endpoint: `font/${id}`, url: `http://127.0.0.1:30001/ab/font/${id}`,
  })
})

test("Font upload bytes go to Workspace via private RPC and oversized upload fails closed", async () => {
  const seen = []
  const auxiliary = await createWorkspaceFontProxy(async (operation, args) => {
    seen.push({ operation, args })
    return { handled: true, status: 200, headers: { "Content-Type": "application/json" },
      bodyBase64: Buffer.from(JSON.stringify({ value: [], error: null })).toString("base64") }
  })("unused-root-database")
  const uploaded = response()
  assert.equal(await auxiliary.handle(request("POST", [Buffer.from("first"), Buffer.from("second")]),
    uploaded, "font-upload", new URL("http://127.0.0.1:30001/ab/font-upload?name=a.woff")), true)
  assert.equal(uploaded.result().status, 200)
  assert.equal(seen.length, 1)
  assert.equal(Buffer.from(seen[0].args.bodyBase64, "base64").toString(), "firstsecond")
  const rejected = response()
  assert.equal(await auxiliary.handle(request("POST", [Buffer.alloc(8 * 1024 * 1024 + 1)]),
    rejected, "font-upload", new URL("http://127.0.0.1:30001/ab/font-upload")), true)
  assert.equal(rejected.result().status, 422)
  assert.equal(seen.length, 1, "oversized payload must never reach Workspace")
  const issue = JSON.parse(rejected.result().body.toString()).error
  assert.deepEqual(Object.keys(issue).sort(), ["source", "operation", "type", "message", "data", "causes"].sort())
})
