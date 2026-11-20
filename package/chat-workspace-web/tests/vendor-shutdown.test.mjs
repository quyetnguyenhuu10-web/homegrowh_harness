import test from "node:test"
import assert from "node:assert/strict"
import { createWebVendorOwner } from "../src/vendor.owner.ts"

test("Web Host stops the two existing vendor APIs with their actual lifecycle IDs", async () => {
  const invoked = { "codex-gateway": [], antigravity: [] }
  const registrations = []
  const errors = []
  const owner = await createWebVendorOwner(".", "test-grant",
    async request => { registrations.push(request); return { ok: true } },
    issue => errors.push(issue),
    async id => ({
      async invoke({ api }) {
        invoked[id].push(api)
        if (api === 13) return { value: [{ model_id: "test-model" }], error: null }
        if (api === 19) return { running: true }
        if (id === "codex-gateway" && api === 21)
          return { stopped: true }
        if (id === "antigravity" && api === 4)
          return { value: { stopped: true }, error: null }
        throw Error(`Unknown ${id} plugin API: ${api}`)
      },
    }))
  await owner.close()
  assert.equal(registrations.length, 2)
  assert.deepEqual(invoked["codex-gateway"], [13, 19, 21])
  assert.deepEqual(invoked.antigravity, [13, 19, 4])
  assert.deepEqual(errors, [])
})
