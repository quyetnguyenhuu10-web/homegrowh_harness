import assert from "node:assert/strict"
import { test } from "node:test"
import { createWorkspaceHttpRpc } from "../src/backend/workspace_http_rpc.public.ts"

const issue = operation => ({ source: "chat_workspace", operation,
  type: "validation_error", message: "Expected failure", data: [], causes: [] })

async function bootstrap(t) {
  const rpc = createWorkspaceHttpRpc()
  t.after(() => rpc.close())
  const task = rpc.bootstrapRoot({ bootstrap: { initialConversationId: "c1" } })
  const request = await rpc.handle({ type: "poll" })
  assert.equal(request.op, "workspace.bootstrap")
  await rpc.handle({ type: "reply", id: request.id,
    value: { selectedId: "c1" }, error: null })
  await task
  return rpc
}

test("after bootstrap Root carries Chat business requests on existing Session SSE with exact Result reply", async t => {
  const rpc = await bootstrap(t)
  const frames = []
  rpc.attachSessionSse(frame => { frames.push(frame) })
  const task = rpc.call("model.open", { owner: { id: "c1" } })
  assert.deepEqual(frames[0], { kind: "workspace_request",
    requestId: frames[0].requestId, operation: "model.open", args: { owner: { id: "c1" } } })
  const receipt = { requestId: frames[0].requestId, operation: "model.open",
    value: { model_id: "test-model" }, error: null }
  assert.equal(await rpc.handle({ type: "reverse", op: "root.workspace.result", args: receipt }), true)
  assert.deepEqual(await task, { model_id: "test-model" })
  assert.equal(await rpc.handle({ type: "reverse", op: "root.workspace.result", args: receipt }), true,
    "Retrying identical receipt must not re-run Chat business logic")
  await assert.rejects(rpc.handle({ type: "reverse", op: "root.workspace.result",
    args: { ...receipt, value: { model_id: "changed" } } }), cause =>
    cause?.operation === "workspace_http" && /changed its identity/.test(cause.message))
})

test("SSE RPC rejects mismatched operation and invalid receipt without releasing the pending Root callback", async t => {
  const rpc = await bootstrap(t)
  const frames = []
  rpc.attachSessionSse(frame => frames.push(frame))
  const task = rpc.call("model.validate", { owner: { id: "c1" }, selection: { model_id: "test" } })
  const id = frames[0].requestId
  await assert.rejects(rpc.handle({ type: "reverse", op: "root.workspace.result",
    args: { requestId: id, operation: "model.open", value: true, error: null } }),
  cause => cause?.operation === "workspace_http" && /mismatched/.test(cause.message))
  await assert.rejects(rpc.handle({ type: "reverse", op: "root.workspace.result",
    args: { requestId: id, operation: "model.validate", value: true,
      error: issue("model_validate") } }), cause =>
    cause?.operation === "workspace_http" && /Invalid Chat-owned SSE result/.test(cause.message))
  const failure = issue("model_validate")
  assert.equal(await rpc.handle({ type: "reverse", op: "root.workspace.result",
    args: { requestId: id, operation: "model.validate", value: null, error: failure } }), true)
  await assert.rejects(task, cause => cause === failure)
})

test("SSE request publish failures are fail-closed and no Workspace poll fallback occurs", async t => {
  const rpc = await bootstrap(t)
  rpc.attachSessionSse(() => { throw Error("Private Session subscriber disconnected") })
  await assert.rejects(rpc.call("repository.snapshot", {}),
    /Private Session subscriber disconnected/)
  assert.throws(() => rpc.attachSessionSse(() => {}), cause =>
    cause?.operation === "workspace_http" && /cannot be attached/.test(cause.message))
})
