import assert from "node:assert/strict"
import { test } from "node:test"
import { createWorkspaceHttpRpc } from "../src/backend/workspace_http_rpc.public.ts"

test("Chat installs only an identified, already confirmed Root conversation", async () => {
  const received = []
  const bridge = createWorkspaceHttpRpc()
  try {
    const ready = bridge.bootstrapRoot({
      bootstrap: {},
      conversationInstall: async conversationId => {
        received.push(conversationId)
        return { conversationId }
      },
    })
    const bootstrap = await bridge.handle({ type: "poll" })
    assert.equal(bootstrap.op, "workspace.bootstrap")
    await bridge.handle({ type: "reply", id: bootstrap.id, value: {}, error: null })
    await ready
    const install = id => bridge.handle({ type: "reverse", op: "root.conversation.install",
      args: { conversationId: id } })
    assert.deepEqual(await install("vendor_1"), { conversationId: "vendor_1" })
    for (const id of ["new", "../repo", "", "a".repeat(161)])
      await assert.rejects(install(id), { operation: "workspace_http" })
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.conversation.install",
      args: { conversationId: "vendor_2", repositoryPath: "C:/foreign" } }),
    { operation: "workspace_http" })
    assert.deepEqual(received, ["vendor_1"], "Unknown paths and identities never reach Root's owner")
  } finally { await bridge.close() }
})

test("Chat installation fails closed when Root has no installation capability", async () => {
  const bridge = createWorkspaceHttpRpc()
  try {
    const ready = bridge.bootstrapRoot({ bootstrap: {} })
    const bootstrap = await bridge.handle({ type: "poll" })
    await bridge.handle({ type: "reply", id: bootstrap.id, value: {}, error: null })
    await ready
    await assert.rejects(bridge.handle({ type: "reverse", op: "root.conversation.install",
      args: { conversationId: "vendor_1" } }), { operation: "workspace_http" })
  } finally { await bridge.close() }
})
