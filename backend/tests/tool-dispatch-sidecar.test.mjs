import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { test } from "node:test"

const root = resolve(import.meta.dirname, "../..")
const { build } = createRequire(join(root, "host/desktop/package.json"))("esbuild")
const bundle = await build({
  entryPoints: [join(root, "package/chat-workspace/src/backend/session_tool_executor.public.ts")],
  bundle: true, write: false, format: "esm", platform: "node", target: "node24",
})
const { createSessionToolExecutorOwner } = await import("data:text/javascript;base64,"
  + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

test("failed Workspace policy lookup preserves the original error and releases the Send identity", async () => {
  const issue = { source: "workspace", operation: "policy", type: "not_found",
    message: "Repository fixture missing", data: [{ owner: "c" }], causes: [] }
  let attempts = 0
  const owner = createSessionToolExecutorOwner({
    executable: process.execPath, report: assert.fail, async resolvePolicy() { attempts++; throw issue },
  })
  await assert.rejects(owner.prepare("c", "s", root), cause => cause === issue)
  await assert.rejects(owner.prepare("c", "s", root), cause => cause === issue)
  assert.equal(attempts, 2)
  await owner.close()
})

test("concurrent prepare for the same Send cannot steal its pending Workspace lease", async () => {
  const lease = Promise.withResolvers()
  let released = 0
  const owner = createSessionToolExecutorOwner({
    executable: process.execPath, report: assert.fail, resolvePolicy: () => lease.promise,
  })
  const opening = owner.prepare("c", "s", root)
  assert.throws(() => owner.prepare("c", "s", root), { operation: "tool_executor_start" })
  const cleanup = owner.release("c", "s")
  const shutdown = owner.close()
  lease.resolve({ policy: {}, release: async () => { released++ } })
  await assert.rejects(opening, { operation: "tool_executor_start" })
  await cleanup
  await shutdown
  assert.equal(released, 1)
  await owner.close()
})

test("Workspace shutdown releases each pending Send before returning and rejects new starts", async () => {
  const leases = new Map([["a", Promise.withResolvers()], ["b", Promise.withResolvers()]])
  const released = []
  const owner = createSessionToolExecutorOwner({
    executable: process.execPath, report: assert.fail, resolvePolicy: id => leases.get(id).promise,
  })
  const opening = [...leases.keys()].map(id => owner.prepare(id, "send", root))
  const closed = owner.close()
  for (const [id, lease] of leases)
    lease.resolve({ policy: {}, release: async () => { released.push(id) } })
  await Promise.all(opening.map(item => assert.rejects(item, { operation: "tool_executor_start" })))
  await closed
  assert.deepEqual(released.sort(), ["a", "b"])
  assert.throws(() => owner.prepare("a", "new", root), { operation: "tool_executor_start" })
})
