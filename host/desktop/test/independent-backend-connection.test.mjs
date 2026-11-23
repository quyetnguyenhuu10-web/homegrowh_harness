import assert from "node:assert/strict"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve, join } from "node:path"
import { test, after } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const require = createRequire(resolve(root, "host/desktop/package.json"))
const { build } = require("esbuild")
const directory = await mkdtemp(join(tmpdir(), "hh-host-connect-"))
const bundle = join(directory, "workspace-runtime.mjs")
await build({
  entryPoints: [resolve(root, "host/desktop/src/desktop_host.workspace_runtime.support_public.ts")],
  outfile: bundle, bundle: true, format: "esm", platform: "node", target: "node24",
})
after(() => rm(directory, { recursive: true, force: true }))
const { createDesktopHostWorkspaceRuntime } = await import(pathToFileURL(bundle).href)
const start = async server => {
  await new Promise((done, fail) => {
    server.once("error", fail)
    server.listen(0, "127.0.0.1", done)
  })
  return `http://127.0.0.1:${server.address().port}`
}
const stop = server => new Promise(done => server.close(done))
const port = chat => createDesktopHostWorkspaceRuntime({
  root, argument: key => {
    assert.equal(key, "--chat-model-url")
    return chat
  },
  loadWorkspacePlugin: async () => ({ manifest: {
    id: "chat-workspace", capabilities: { provides: [{ capability: "workspace.chat" }] },
  } }),
  invoke: async () => ({
    pluginId: "chat-workspace", runtimeEntry: "dist/backend/workspace_service.mjs",
    rendererEntry: "dist/desktop/index.html",
    embeddedScript: "main.js", embeddedStyle: "main.css",
  }),
  resultError: cause => ({ value: null, error: cause }),
  protocol: {
    error: (_, message) => new Error(message),
    object: value => !!value && typeof value === "object" && !Array.isArray(value),
  },
})

test("Desktop uses one configured Chat listener for UI, model and feature commands", async () => {
  const calls = []
  const server = createServer(async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    const input = JSON.parse(Buffer.concat(body).toString("utf8"))
    assert.equal(req.headers["x-hh-chat-host"], undefined)
    assert.equal(req.headers.authorization, undefined)
    calls.push([req.url, input.request.method])
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      value: true, error: null,
    }))
  })
  const origin = await start(server)
  try {
    const service = port(origin + "/v1/models")
    const joined = await service.launchWorkspace()
    assert.equal(joined.url, origin + "/chat/index.html")
    assert.equal(joined.entry.pluginId, "chat-workspace")
    assert.deepEqual(calls, [], "Desktop reads configuration without probing any endpoint")
    for (const request of [
      { method: "models_refresh" }, { method: "bootstrap" },
      { method: "get_access", conversationId: "c1" },
      { method: "vendor_conversation", action: "repositories", extensionId: "trusted-extension" },
    ]) assert.equal((await service.sendChat(request)).error, null)
    assert.deepEqual(calls, [
      ["/v1/models", "models_refresh"], ["/v1/chat/requests", "bootstrap"],
      ["/v1/chat/requests", "get_access"], ["/v1/chat/requests", "vendor_conversation"],
    ])
    await joined.close()
    assert.equal(server.listening, true)
  } finally { await stop(server) }
})

test("Desktop loads its configured Chat URL while the listener host is offline", async () => {
  const joined = await port("http://127.0.0.1:9/v1/models").launchWorkspace()
  assert.equal(joined.url, "http://127.0.0.1:9/chat/index.html")
  await joined.close()
})

test("Desktop rejects missing or invalid Chat configuration without a probe", async () => {
  await assert.rejects(port(undefined).launchWorkspace(), /Missing --chat-model-url/)
  await assert.rejects(port("http://127.0.0.1:5555/invalid").launchWorkspace(), /Chat control must/)
  await assert.rejects(port("http://localhost:5556/v1/models").launchWorkspace(), /Chat control must/)
})
