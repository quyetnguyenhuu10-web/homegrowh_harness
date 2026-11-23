import assert from "node:assert/strict"
import { test } from "node:test"
import { request as httpRequest } from "node:http"
import { openRootHttp } from "../src/root_http.ts"

const ports = {
  listConversations: () => [{ id: "conversation", title: "Local" }],
  createConversation: () => null, readHistory: () => null,
  renameConversation: () => null, deleteConversation: () => null,
  send: () => null, control: () => null, enqueueInput: () => null,
  transcript: () => null, feedback: () => null,
  terminalOutput: () => null, terminalHistory: () => null,
  toolProgress: () => null, toolResult: () => null, toolDecision: () => null,
  uploadImage: async () => null,
  readImage: async () => ({ bytes: Buffer.alloc(0), mime: "image/png" }),
  exportDatabase: async () => ({ file: "", remove: async () => {} }),
  stream: (_, response) => response.end(),
}
const normalize = cause => cause
const rawGet = (port, headers) => new Promise((resolve, reject) => {
  const request = httpRequest({ host: "127.0.0.1", port,
    path: "/v1/conversations", method: "GET", headers }, response => {
    const chunks = []
    response.on("data", chunk => chunks.push(chunk))
    response.once("end", () => resolve({ status: response.statusCode,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }))
  })
  request.once("error", reject)
  request.end()
})

test("local Root API starts with no token/env and blocks browser and Host-spoof requests", async t => {
  const service = await openRootHttp({ host: "127.0.0.1", port: 0 }, ports, normalize)
  t.after(() => service.close())
  const origin = `http://127.0.0.1:${service.port}`
  const accepted = await fetch(origin + "/v1/conversations")
  assert.equal(accepted.status, 200)
  assert.deepEqual((await accepted.json()).value, [{ id: "conversation", title: "Local" }])
  assert.equal((await rawGet(service.port, { Origin: "https://outside.example" })).status, 401)
  assert.equal((await rawGet(service.port, { Host: "outside.example" })).status, 401)
  assert.equal((await rawGet(service.port, { Authorization: "Bearer " + "a".repeat(64) })).status, 401)
})

test("Root refuses an externally reachable server without explicit TLS and authentication", async () => {
  await assert.rejects(openRootHttp({ host: "0.0.0.0", port: 0 }, ports, normalize),
    cause => cause?.operation === "listen" && /TLS/.test(cause.message))
  await assert.rejects(openRootHttp({ host: "0.0.0.0", port: 0, tls: {} }, ports, normalize),
    cause => cause?.operation === "listen" && /authentication/.test(cause.message))
})
