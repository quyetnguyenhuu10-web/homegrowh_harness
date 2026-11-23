import assert from "node:assert/strict"
import { test } from "node:test"
import { createServer } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"
import { createWorkspaceHttpRpc } from "../src/backend/workspace_http_rpc.public.ts"

// This HTTP routing test does not exercise DesktopRequest parsing. Supply a
// deliberately minimal accepted-request stub so it can run as plain Node TS.
const isRequest = value => value !== null && typeof value === "object"
  && typeof value.method === "string"
const normalize_error = (cause, context) => ({ source: context.source,
  operation: context.operation, type: "dependency_error", message: String(cause),
  data: [], causes: [] })

test("Root HTTP transports permission and Send commands only to Chat owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-permission-route-"))
  const rootSeen = [], workspaceSeen = []
  let server
  try {
    await writeFile(join(directory, "index.html"), "ready")
    server = await createWorkspaceServerOwner({ createServer, isRequest, normalize_error })
      .openChatWorkspaceServer(directory, async request => {
        rootSeen.push(request.method)
        return { owner: "root" }
      }, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      async request => {
        workspaceSeen.push(request.method)
        return { owner: "chat" }
      })
    const base = server.url.slice(0, -"index.html".length)
    const post = async request => {
      const response = await fetch(base + "api", { method: "POST", headers: {
        "content-type": "application/json",
      }, body: JSON.stringify({ request }) })
      assert.equal(response.status, 200)
      return (await response.json()).value
    }
    assert.deepEqual(await post({ method: "get_access", conversationId: "a" }), { owner: "chat" })
    assert.deepEqual(await post({ method: "set_permission", conversationId: "a",
      field: "host_loopback", value: false }), { owner: "chat" })
    assert.deepEqual(await post({ method: "set_read_only_folders", conversationId: "a",
      paths: [] }), { owner: "chat" })
    assert.deepEqual(await post({ method: "send", input: { conversationId: "a", id: "s1",
      text: "hello", items: { model_id: "test" } } }), { owner: "chat" })
    assert.deepEqual(await post({ method: "bootstrap" }), { owner: "root" })
    assert.deepEqual(workspaceSeen, ["get_access", "set_permission", "set_read_only_folders", "send"])
    assert.deepEqual(rootSeen, ["bootstrap"])
  } finally {
    await server?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("Workspace reverse cannot admit Session Send or invoke a removed completion barrier", async () => {
  const bridge = createWorkspaceHttpRpc()
  try {
    const started = bridge.bootstrapRoot({ bootstrap: {} })
    const boot = await bridge.handle({ type: "poll" })
    await bridge.handle({ type: "reply", id: boot.id, value: {}, error: null })
    await started
    const request = { method: "send", input: { conversationId: "a", id: "s1" } }
    const model = { provider: "openai", staticConfig: {
      model: { id: "test-model", url: "http://127.0.0.1:4000/v1/responses" },
      protocol: {}, context: {}, tools: {}, conversation: {}, runtime: {},
    } }
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.session.send",
      args: { request, model } }), { operation: "workspace_http" })
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.session.wait",
      args: { conversationId: "a", sendId: "s1" } }), { operation: "workspace_http" })
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.session.send",
      args: { request, prepared: { endpoint: "untrusted", policy: {} }, model } }),
    { operation: "workspace_http" })
  } finally { await bridge.close() }
})
