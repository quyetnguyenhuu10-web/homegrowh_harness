import { test } from "node:test"
import assert from "node:assert/strict"
import { createModelCatalogCache } from "@hh/chat-client/model-catalog"
import { applyActivitySnapshot, pageRpcChange, deliverHostErrorOnce } from "@hh/chat-client/receipts"

const port = { object: value => !!value && typeof value === "object" && !Array.isArray(value),
  error: (operation, message) => Object.assign(new Error(message), { operation }) }

test("catalog tokens reuse exact arrays; stale events cannot replace newer catalog", () => {
  const cache = createModelCatalogCache(port)
  const models = [{ id: "first" }]
  assert.equal(cache.hydrate({ models, modelCatalogToken: "a", modelCatalogRevision: 2 }).models, models)
  assert.equal(cache.hydrate({ modelCatalogToken: "a" }).models, models)
  assert.equal(cache.accept({ type: "model_catalog", modelCatalogToken: "older", revision: 1, models: [] }), models)
  const next = [{ id: "next" }]
  assert.equal(cache.accept({ type: "model_catalog", modelCatalogToken: "b", revision: 3, models: next }), next)
  assert.throws(() => cache.hydrate({ modelCatalogToken: "a" }), /out of sync/)
  assert.equal(cache.accept({ type: "model_catalog", models: [] }).length, 0)
  assert.equal(cache.token(), undefined)
})

test("activity snapshots validate the whole batch before any receipt is delivered", () => {
  const receipt = { conversationId: "c", sendId: "s", status: "running", startedAtMs: 12 }
  const seen = []
  assert.throws(() => applyActivitySnapshot([receipt, { ...receipt, sendId: "" }], r => seen.push(r), port),
    /invalid conversation lifecycle snapshot/)
  assert.deepEqual(seen, [])
  applyActivitySnapshot([receipt], r => seen.push(r), port)
  assert.equal(seen[0], receipt)
})

test("page receipt preserves rejection and exact correlation; error notices are bounded", () => {
  const request = { requestId: 5, direction: "older" }
  const change = { type: "batch", direction: "older", mutations: [],
    response: { requestId: 5, hasMore: true, hasOlder: true, hasNewer: false } }
  assert.equal(pageRpcChange(false, request), null)
  assert.equal(pageRpcChange(change, request), change)
  assert.throws(() => pageRpcChange(change, { ...request, requestId: 6 }), /does not match/)
  assert.throws(() => pageRpcChange(change, { ...request, direction: "newer" }), /does not match/)
  const seen = new Set(), reports = []
  const report = cause => reports.push(cause)
  deliverHostErrorOnce("first", "id", seen, report)
  deliverHostErrorOnce("duplicate", "id", seen, report)
  for (let i = 0; i < 512; i++) deliverHostErrorOnce(i, String(i), seen, report)
  assert.equal(seen.size, 512)
  assert.equal(seen.has("id"), false)
  deliverHostErrorOnce("without id", undefined, seen, report)
  assert.equal(reports.length, 514)
})
