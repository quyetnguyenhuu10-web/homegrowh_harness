import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openRootBackend } from "../dist/root.mjs"

const repo = fileURLToPath(new URL("../..", import.meta.url))
const token = randomBytes(32).toString("hex")
const auth = { Authorization: "Bearer " + token }
const config = databaseRoot => ({
  databaseRoot,
  catalogDbPath: join(databaseRoot, "catalog.sqlite"),
  protocolPath: join(repo, "configs", "model_protocol.json"),
  runtimePath: join(repo, "configs", "runtimev2.toml"),
  nativeExecutable: join(databaseRoot, "session.exe"),
})
const open = databaseRoot => openRootBackend(config(databaseRoot),
  { host: "127.0.0.1", port: 0, token }, [])

test("Root serves authenticated SQLite operations without another process or registration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-root-api-"))
  let root
  try {
    root = await open(directory)
    let url = "http://127.0.0.1:" + root.port
    const get = path => fetch(url + path, { headers: auth })
    const post = (path, body) => fetch(url + path, { method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const unauthenticated = await fetch(url + "/v1/conversations")
    assert.equal(unauthenticated.status, 401)
    await unauthenticated.text()
    assert.deepEqual(await (await get("/v1/conversations")).json(), { value: [], error: null })
    const legacy = await post("/v1/workspace", { type: "poll" })
    assert.equal(legacy.status, 404)
    await legacy.text()
    const approval = await post("/v1/tool/decision", {})
    assert.equal(approval.status, 404)
    await approval.text()

    const created = await (await post("/v1/conversations", { id: "native-1" })).json()
    assert.equal(created.error, null)
    assert.deepEqual(Object.keys(created.value).sort(), ["id", "title"])
    const generated = await (await post("/v1/conversation/title", {
      conversationId: "native-1", title: "Original first Send title",
      ifTitle: "Cuộc trò chuyện mới",
    })).json()
    assert.deepEqual(generated, {
      value: { id: "native-1", title: "Original first Send title" }, error: null,
    }, "A first Send may atomically name only a still-untitled conversation")
    const changed = await (await post("/v1/conversation/title", {
      conversationId: "native-1", title: "Independent Root",
    })).json()
    assert.deepEqual(changed, { value: { id: "native-1", title: "Independent Root" }, error: null })
    const staleFirstSend = await (await post("/v1/conversation/title", {
      conversationId: "native-1", title: "Stale automatic candidate",
      ifTitle: "Cuộc trò chuyện mới",
    })).json()
    assert.deepEqual(staleFirstSend, changed,
      "An auto-title from a late Send must never replace a manual title")
    const events = await get("/session-events")
    try {
      assert.equal(events.status, 200)
      assert.match(events.headers.get("content-type"), /^text\/event-stream\b/)
    } finally { await events.body.cancel() }
    await root.close()

    root = await open(directory)
    url = "http://127.0.0.1:" + root.port
    assert.deepEqual(await (await get("/v1/conversations")).json(), {
      value: [{ id: "native-1", title: "Independent Root" }], error: null,
    })
    const deleted = await (await post("/v1/conversation/delete", { conversationId: "native-1" })).json()
    assert.deepEqual(deleted, { value: { deletedId: "native-1" }, error: null })
    assert.deepEqual(await (await get("/v1/conversations")).json(), { value: [], error: null })
  } finally {
    await root?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("Root refuses a remote plaintext listener and a missing API token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-root-listener-"))
  try {
    await assert.rejects(openRootBackend(config(directory),
      { host: "0.0.0.0", port: 0, token }, []), { operation: "listen", type: "configuration_error" })
    await assert.rejects(openRootBackend(config(directory),
      { host: "127.0.0.1", port: 0, token: "" }, []), { operation: "listen", type: "configuration_error" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Root's public HTTP contract works without a Chat endpoint client", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-root-endpoint-client-"))
  let root
  try {
    root = await open(directory)
    const requests = []
    const base = "http://127.0.0.1:" + root.port
    const call = async (method, path, body) => {
      requests.push([method, path])
      return fetch(base + path, { method, headers: { ...auth, ...(body === undefined
        ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    }
    assert.deepEqual(requests, [])
    assert.deepEqual(await (await call("GET", "/v1/conversations")).json(),
      { value: [], error: null })
    const created = await (await call("POST", "/v1/conversations", { id: "endpoint-client" })).json()
    assert.deepEqual(created, { value: { id: "endpoint-client", title: "Cuộc trò chuyện mới" }, error: null })
    const stream = await call("GET", "/session-events")
    assert.equal(stream.status, 200)
    await stream.body.cancel()
    const rejected = await call("POST", "/v1/session/send", {
      request: { conversationId: created.value.id, sendId: "send-1", text: "test" },
    })
    assert.equal(rejected.status, 400)
    assert.deepEqual((await rejected.json()).error.type, "validation_error")
    assert.deepEqual(requests, [
      ["GET", "/v1/conversations"],
      ["POST", "/v1/conversations"],
      ["GET", "/session-events"],
      ["POST", "/v1/session/send"],
    ])
  } finally {
    await root?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
