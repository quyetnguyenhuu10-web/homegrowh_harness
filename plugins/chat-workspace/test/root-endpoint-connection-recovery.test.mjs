import assert from "node:assert/strict"
import { test } from "node:test"
import { createRootEndpointClient } from "../scripts/root-endpoint-client.mjs"

const root = "http://127.0.0.1:8080"
const socketReset = () => new TypeError("fetch failed", {
  cause: Object.assign(new Error("read ECONNRESET"), {
    code: "ECONNRESET", errno: -4077, syscall: "read",
  }),
})

test("Chat recovers a transient Root catalog socket reset without duplicate data changes", async () => {
  const requests = []
  const client = createRootEndpointClient(root, undefined, (url, options) => {
    requests.push({ url: url.pathname, method: options.method })
    if (requests.length < 3) throw socketReset()
    return Response.json({ value: [{ id: "c1", title: "Retained" }], error: null })
  })
  assert.deepEqual(await client.listConversations(), [{ id: "c1", title: "Retained" }])
  assert.deepEqual(requests, Array.from({ length: 3 }, () =>
    ({ url: "/v1/conversations", method: "GET" })))
})

test("persistent Root connection resets preserve the original nested error after bounded retries", async () => {
  let calls = 0
  const client = createRootEndpointClient(root, undefined, () => {
    calls++
    throw socketReset()
  })
  await assert.rejects(client.listConversations(), cause =>
    cause.operation === "/v1/conversations" && cause.message === "fetch failed"
    && cause.causes?.[0]?.message === "read ECONNRESET")
  assert.equal(calls, 3, "A permanently unavailable Root cannot cause infinite reconnects")
})

test("ambiguous POST failures and non-catalog GETs are NEVER replayed", async () => {
  const requests = []
  const client = createRootEndpointClient(root, undefined, (url, options) => {
    requests.push([options.method, url.pathname])
    throw socketReset()
  })
  await assert.rejects(client.createConversation({ id: "c1" }),
    cause => cause.operation === "/v1/conversations")
  await assert.rejects(client.send({ request: { conversationId: "c1" } }),
    cause => cause.operation === "/v1/session/send")
  await assert.rejects(client.events(),
    cause => cause.operation === "/session-events")
  assert.deepEqual(requests, [
    ["POST", "/v1/conversations"], ["POST", "/v1/session/send"],
    ["GET", "/session-events"],
  ])
})

test("an aborted Root catalog request is never retried", async () => {
  const controller = new AbortController()
  let calls = 0
  const client = createRootEndpointClient(root, undefined, () => {
    calls++
    controller.abort()
    throw socketReset()
  })
  await assert.rejects(client.listConversations(controller.signal),
    cause => cause.operation === "/v1/conversations")
  assert.equal(calls, 1)
})
