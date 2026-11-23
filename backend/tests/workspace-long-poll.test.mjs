import assert from "node:assert/strict"
import { test } from "node:test"
import { createServer, request } from "node:http"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"
import { createWorkspaceHttpRpc } from "../src/backend/workspace_http_rpc.public.ts"

test("HTTP Workspace poll stays connected during Root's independent pre-bootstrap", {
  timeout: 22000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-long-poll-"))
  let server
  const bridge = createWorkspaceHttpRpc()
  try {
    await mkdir(join(directory, "assets"))
    await writeFile(join(directory, "assets/index.html"), "ready")
    server = await createWorkspaceServerOwner({ createServer, isRequest: () => false,
      normalize_error: cause => ({ source: "test", operation: "http", type: "dependency_error",
        message: String(cause), data: [], causes: [] }) }).openChatWorkspaceServer(
      join(directory, "assets"), async () => null, undefined, undefined, undefined,
      undefined, undefined, undefined, request => bridge.handle(request))
    const url = new URL("/v1/workspace", server.url)
    const body = '{"type":"poll"}'
    const started = Date.now()
    const result = await new Promise((resolve, reject) => {
      const req = request(url, { method: "POST", headers: {
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
      } }, res => {
        const chunks = []
        res.on("data", chunk => chunks.push(chunk))
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }))
      })
      req.on("error", reject)
      req.end(body)
    })
    assert.equal(result.status, 200)
    assert.deepEqual(JSON.parse(result.body), { value: null, error: null })
    assert.ok(Date.now() - started >= 14500)
  } finally {
    await bridge.close()
    await server?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
