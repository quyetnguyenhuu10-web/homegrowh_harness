import assert from "node:assert/strict"
import { test } from "node:test"
import { createRootEndpointClient } from "../scripts/root-endpoint-client.mjs"

const token = "f".repeat(64)

test("Configured Root API uses HTTPS away from loopback and validates its bearer token locally", () => {
  for (const invalid of [
    "http://root.example.test", "http://192.168.0.10", "https://root.example.test/redirect",
    "https://root.example.test/?secret=bad", "https://user:pass@root.example.test",
  ]) assert.throws(() => createRootEndpointClient(invalid, token))
  assert.throws(() => createRootEndpointClient("https://root.example.test", ""))
})

test("A configured remote operation sends one request to its endpoint and forbids redirects", async () => {
  const calls = []
  const client = createRootEndpointClient("https://root.example.test", token, (url, options) => {
    calls.push({ url: url.href, ...options })
    return Promise.resolve(Response.json({ value: [], error: null }))
  })
  assert.deepEqual(calls, [])
  assert.deepEqual(await client.listConversations(), [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://root.example.test/v1/conversations")
  assert.equal(calls[0].method, "GET")
  assert.equal(calls[0].redirect, "error")
  assert.equal(calls[0].headers.Authorization, "Bearer " + token)
})
