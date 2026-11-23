import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { createRootEndpointClient } from "../scripts/root-endpoint-client.mjs"

const token = "a".repeat(64)

const ROOT_ERROR = {
  source: "backend", operation: "session_send", type: "dependency_error",
  message: "Native Session unavailable", data: [{ session: "missing" }],
  causes: [{ source: "sessions", operation: "admit", type: "runtime_error",
    message: "Native runtime closed", data: [], causes: [] }],
}

test("prepared Chat Send reaches Root HTTP admission directly with Result", async () => {
  const seen = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString("utf8")
    const packet = JSON.parse(raw)
    seen.push({ path: req.url, method: req.method, headers: req.headers, packet, raw })
    res.writeHead(packet.model.provider === "failure" ? 503 : 200,
      { "Content-Type": "application/json" })
    res.end(JSON.stringify(packet.model.provider === "failure"
      ? { value: null, error: ROOT_ERROR }
      : { value: { accepted: true, sendId: "s1" }, error: null }))
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  try {
    const root = `http://127.0.0.1:${server.address().port}`
    const client = createRootEndpointClient(root, token)
    const request = { conversationId: "c1", sendId: "s1", text: "test" }
    const model = { provider: "openai", staticConfig: { model: { id: "gpt-test" } } }
    assert.deepEqual(await client.send({ request, model }),
      { accepted: true, sendId: "s1" })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].path, "/v1/session/send")
    assert.equal(seen[0].method, "POST")
    assert.equal(seen[0].headers.authorization, "Bearer " + token)
    assert.equal(seen[0].headers["content-type"], "application/json")
    assert.deepEqual(seen[0].packet, { request, model })
    await assert.rejects(client.send({ request,
      model: { ...model, provider: "failure" } }), error => {
      assert.deepEqual(error, ROOT_ERROR, "Six-field Root error and nested causes must survive")
      return true
    })
    assert.deepEqual(seen.map(entry => entry.path),
      ["/v1/session/send", "/v1/session/send"])
  } finally {
    await new Promise(done => server.close(done))
  }
})

test("prepared Send HTTP rejects oversized payloads before transmission", async () => {
  let received = 0
  const server = createServer((_req, res) => {
    received++
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ value: true, error: null }))
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  try {
    const client = createRootEndpointClient(
      `http://127.0.0.1:${server.address().port}`, token)
    const request = { conversationId: "c1", sendId: "s1", text: "test" }
    await assert.rejects(client.send({ request, model: {
      staticConfig: "a".repeat(16 * 1024 * 1024),
    } }), error => error?.operation === "/v1/session/send"
      && error.message.includes("16 MiB"))
    assert.equal(received, 0)
  } finally {
    await new Promise(done => server.close(done))
  }
})
