import assert from "node:assert/strict"
import { createServer, request as httpRequest } from "node:http"
import { connect } from "node:net"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openSequenceJournal } from "@hh/sequence-journal"
import { openBackendEventJournal } from "../src/event_journal.shared_leaf.ts"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"

const OWNER = "a".repeat(64)
const WRONG = "b".repeat(64)

async function fixture(t, _unusedToken = OWNER, lanIp, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "hh-private-session-events-"))
  const assets = join(root, "assets")
  await mkdir(assets)
  await writeFile(join(assets, "index.html"), "ok")
  // Even if an asset has this name, the private route may never fall through.
  await writeFile(join(assets, "session-events"), "private route asset leak")
  const mobileAssets = join(root, "mobile")
  if (lanIp) {
    await mkdir(mobileAssets)
    await writeFile(join(mobileAssets, "index.html"), "mobile")
  }
  const journal = openBackendEventJournal(join(root, "db"), { openSequenceJournal })
  const { openChatWorkspaceServer } = createWorkspaceServerOwner({
    createServer: listener => {
      const http = createServer(lanIp ? (req, res) => {
        // Simulate a real LAN peer without requiring a physical interface.
        if (req.headers.host?.startsWith(lanIp + ":")) {
          Object.defineProperty(req.socket, "localAddress", { value: lanIp })
          Object.defineProperty(req.socket, "remoteAddress", { value: "192.168.91.40" })
        }
        listener(req, res)
      } : (req, res) => {
        if (options.forceFirstFrameBackpressure && req.url?.endsWith("/session-events")) {
          const realWrite = res.write.bind(res)
          let forced = false
          res.write = (chunk, ...args) => {
            const accepted = realWrite(chunk, ...args)
            // Node accepted this first native frame, but signals temporary
            // backpressure. Hold drain until the test explicitly releases it.
            if (!forced && typeof chunk === "string" && chunk.startsWith("data: ")) {
              forced = true
              return false
            }
            return accepted
          }
          options.releaseDrain = () => res.emit("drain")
        }
        listener(req, res)
      })
      // Models an idle timeout imposed by an HTTP runtime/network component.
      // This is deliberately not part of the Root production configuration.
      if (options.idleTimeoutMs) http.timeout = options.idleTimeoutMs
      return http
    },
    isRequest: value => options.api === true && value?.method === "bootstrap",
    ...(lanIp ? { networkInterfaces: () => ({ ethernet: [{
      address: lanIp, family: "IPv4", netmask: "255.255.255.0", internal: false,
    }] }) } : {}),
    normalize_error: cause => ({
      source: "test", operation: "http", type: "dependency_error",
      message: cause instanceof Error ? cause.message : String(cause),
      data: [], causes: [],
    }),
  })
  const server = await openChatWorkspaceServer(assets, async request => {
    if (options.api === true && request.method === "bootstrap") return { alive: true }
    throw Error("Unexpected public API request")
  }, undefined, undefined, undefined,
  lanIp ? { lanIp, mobileAssets } : undefined, journal)
  t.after(async () => {
    await server.close()
    journal.close()
    await rm(root, { recursive: true, force: true })
  })
  return { server, journal, base: server.url.slice(0, -"index.html".length) }
}

function subscribe(base, token = OWNER, options = {}) {
  return fetch(base + "session-events", {
    ...options,
    headers: options.headers,
  })
}

async function frames(reader, count, ids = []) {
  let buffer = ""
  const found = []
  const decoder = new TextDecoder()
  while (found.length < count) {
    const { value, done } = await reader.read()
    if (done) throw new Error("Session event SSE closed unexpectedly")
    buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n")
    let end
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const data = frame.split("\n").find(line => line.startsWith("data: "))
      if (data) {
        const id = frame.split("\n").find(line => line.startsWith("id: "))
        if (id) ids.push(id.slice("id: ".length))
        found.push(JSON.parse(data.slice("data: ".length)))
      }
    }
  }
  return found
}

async function rawGet(base, headers) {
  const url = new URL(base)
  const payload = [
    `GET ${url.pathname}session-events HTTP/1.1`,
    `Host: ${url.host}`,
    "Connection: close",
    ...headers.map(([key, value]) => `${key}: ${value}`),
    "", "",
  ].join("\r\n")
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), "127.0.0.1")
    let data = ""
    socket.setTimeout(1500, () => { socket.destroy(); reject(new Error("HTTP response timeout")) })
    socket.once("connect", () => socket.write(payload))
    socket.on("data", chunk => { data += chunk.toString("utf8") })
    socket.once("end", () => resolve(data))
    socket.once("error", reject)
  })
}

test("direct Session SSE denies browser headers and rejects wrong HTTP methods", async t => {
  const { base, server } = await fixture(t)
  for (const headers of [
    { "sec-fetch-site": "same-origin" },
    { referer: base + "index.html" },
    { origin: new URL(base).origin },
  ]) {
    const denied = await fetch(base + "session-events", { headers })
    assert.equal(denied.status, 403)
    assert.equal(await denied.text(), "")
  }
  assert.equal((await fetch(base + "session-events", {
    method: "POST", body: "{}",
  })).status, 404)
  assert.equal((await fetch(base + "invalid/" +
    "session-events")).status, 404)
  assert.throws(() => server.emitSessionEvent({
    conversationId: "conv", sendId: "send", event: { type: "tool_call" },
  }), /no authenticated subscriber/)
})

test("private Session SSE preserves original tool event fields and ordering, separate from UI and EventJournal", async t => {
  const { base, journal, server } = await fixture(t)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const response = await subscribe(base, OWNER, { signal: abort.signal })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /^text\/event-stream/)
  assert.equal(response.headers.get("cache-control"), "no-store")
  const reader = response.body.getReader()

  const event1 = Object.freeze({
    kind: "event", sequence: 7, timestamp_ms: 100, source: "sessions_v2",
    level: 2, type: "tool_batch_snapshot",
    references: Object.freeze([{ type: "turn", value: "34" }]),
    data: Object.freeze({ tool_call: { id: "call-1", type: "function",
      function: { name: "TerminalRun", arguments: '{"commands":["echo ok"]}' } },
      status: "running" }),
  })
  const event2 = {
    kind: "event", sequence: 8n, timestamp_ms: 9007199254740993n,
    source: "sessions_v2", level: 2, type: "tool_batch_result",
    references: [{ type: "turn", value: "34" }],
    data: { call_id: "call-1", result: {
      role: "tool", tool_call_id: "call-1", content: [{ type: "text", text: "ok" }],
    } },
    command_id: 9n, state: "finished", result: { result: true },
  }
  server.emitSessionEvent({ conversationId: "conv-1", sendId: "send-1", event: event1 })
  server.emitSessionEvent({ conversationId: "conv-1", sendId: "send-1", event: event2 })
  const output = await frames(reader, 2)
  assert.deepEqual(output, [
    { conversationId: "conv-1", sendId: "send-1", event: event1 },
    { conversationId: "conv-1", sendId: "send-1", event: {
      ...event2, sequence: 8, timestamp_ms: "9007199254740993", command_id: 9,
    } },
  ])
  assert.equal(event2.sequence, 8n, "serialization did not mutate the event")
  assert.equal(journal.head(), "0", "raw native events never enter the UI journal")
  const replay = await fetch(base + "events-after?after=0")
  assert.equal(replay.status, 200)
  assert.deepEqual((await replay.json()).events, [])
  const publicStream = await fetch(base + "events", { signal: abort.signal })
  assert.equal(publicStream.status, 200)
  const { value } = await publicStream.body.getReader().read()
  assert.match(Buffer.from(value).toString(), /^: chat workspace event stream/)
  abort.abort()
})

test("Root Workspace request uses the existing Session SSE cursor, not a second business polling stream", async t => {
  const { base, journal, server } = await fixture(t)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const subscribed = await subscribe(base, OWNER, { signal: abort.signal })
  assert.equal(subscribed.status, 200)
  const native = { conversationId: "conversation", sendId: "send", event: {
    kind: "event", sequence: 1, timestamp_ms: 42, source: "sessions_v2",
    level: 2, type: "tool_call", references: [], data: { name: "ReadFile" },
  } }
  const workspace = { kind: "workspace_request", requestId: "7",
    operation: "model.open", args: { owner: { id: "conversation" } } }
  const completed = { kind: "send_finished", conversationId: "conversation",
    sendId: "send", status: "completed" }
  server.emitSessionEvent(native)
  server.emitSessionEvent(workspace)
  server.emitSessionEvent(completed)
  const ids = []
  assert.deepEqual(await frames(subscribed.body.getReader(), 3, ids),
    [native, workspace, completed])
  assert.equal(new Set(ids).size, 3)
  assert.equal(journal.head(), "0", "Workspace commands do not pollute Root durable UI journal")
  abort.abort()
})

test("only one subscriber; ordinary Node backpressure retains every frame until drain", async t => {
  const { base, server } = await fixture(t)
  assert.throws(() => server.emitSessionEvent({
    conversationId: "conv-1", sendId: "send-1", event: { type: "tool_snapshot" },
  }), /no authenticated subscriber/)
  const abortFirst = new AbortController()
  t.after(() => abortFirst.abort())
  const first = await subscribe(base, OWNER, { signal: abortFirst.signal })
  assert.equal(first.status, 200)
  const second = await subscribe(base)
  assert.equal(second.status, 409)
  const expected = [
    { conversationId: "conv-1", sendId: "send-1",
      event: { source: "sessions_v2", type: "tool_result", data: "x".repeat(512 * 1024) } },
    { conversationId: "conv-1", sendId: "send-1",
      event: { source: "sessions_v2", type: "tool_result", data: { state: "done" } } },
  ]
  for (const item of expected) assert.doesNotThrow(() => server.emitSessionEvent(item),
    "A false write return must never be treated as a failed Session delivery")
  const acceptedIds = []
  assert.deepEqual(await frames(first.body.getReader(), 2, acceptedIds), expected)
  assert.equal(acceptedIds.length, 2)
  abortFirst.abort()
  const abortThird = new AbortController()
  t.after(() => abortThird.abort())
  let third
  for (let attempt = 0; attempt < 25; attempt++) {
    third = await subscribe(base, OWNER, { signal: abortThird.signal,
      headers: { "Last-Event-ID": acceptedIds.at(-1) } })
    if (third.status === 200) break
    assert.equal(third.status, 409, "Only the prior closing subscriber may delay reconnect")
    await new Promise(done => setTimeout(done, 20))
  }
  assert.equal(third.status, 200)
  server.emitSessionEvent({ conversationId: "conv-1", sendId: "send-1",
    event: { source: "sessions_v2", type: "tool_result", data: { state: "done" } } })
  assert.deepEqual(await frames(third.body.getReader(), 1), [{
    conversationId: "conv-1", sendId: "send-1",
    event: { source: "sessions_v2", type: "tool_result", data: { state: "done" } },
  }])
  abortThird.abort()
})

test("forced Node write(false) queues original frames FIFO and flushes once on drain", async t => {
  const transport = { forceFirstFrameBackpressure: true }
  const { base, server, journal } = await fixture(t, OWNER, undefined, transport)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const response = await subscribe(base, OWNER, { signal: abort.signal })
  assert.equal(response.status, 200)
  const input = Array.from({ length: 130 }, (_, i) => ({
    conversationId: "burst", sendId: "send-burst",
    event: { kind: "event", sequence: i + 1, source: "sessions_v2",
      type: "tool_result", references: [], data: { index: i, original: "x".repeat(8 * 1024) } },
  }))
  for (const packet of input)
    assert.doesNotThrow(() => server.emitSessionEvent(packet), "Write(false) is not a transport failure")
  const terminal = { kind: "send_finished", conversationId: "burst",
    sendId: "send-burst", status: "completed" }
  server.emitSessionEvent(terminal)
  const pending = frames(response.body.getReader(), input.length + 1)
  const early = await Promise.race([pending.then(() => true),
    new Promise(done => setTimeout(() => done(false), 40))])
  assert.equal(early, false, "Queued frames cannot overtake the first backpressured frame")
  transport.releaseDrain()
  assert.deepEqual(await pending, [...input, terminal],
    "Every native event and its terminal marker must arrive once in original order")
  assert.equal(journal.head(), "0")
  abort.abort()
})

test("a truly stalled private reader hits the 16 MiB cap with a six-field error and closes", async t => {
  const transport = { forceFirstFrameBackpressure: true }
  const { base, server } = await fixture(t, OWNER, undefined, transport)
  const abort = new AbortController()
  t.after(() => abort.abort())
  assert.equal((await subscribe(base, OWNER, { signal: abort.signal })).status, 200)
  const payload = { source: "sessions_v2", type: "tool_result", data: "a".repeat(100 * 1024) }
  let overflow
  for (let index = 0; index < 200; index++) {
    try {
      server.emitSessionEvent({ conversationId: "stalled", sendId: "send",
        event: { ...payload, sequence: index + 1 } })
    } catch (cause) { overflow = cause; break }
  }
  assert.ok(overflow, "Backlog must be bounded when no drain ever arrives")
  assert.deepEqual(Object.keys(overflow).sort(),
    ["source", "operation", "type", "message", "data", "causes"].sort())
  assert.equal(overflow.source, "backend")
  assert.equal(overflow.operation, "session_stream")
  assert.equal(overflow.type, "buffer_full")
  assert.match(overflow.message, /16 MiB/)
  assert.ok(Array.isArray(overflow.data))
  assert.deepEqual(overflow.causes, [])
  assert.throws(() => server.emitSessionEvent({
    conversationId: "stalled", sendId: "send", event: payload,
  }), cause => cause?.operation === "session_stream" && cause.type === "buffer_full")
  abort.abort()
})

test("Root's explicit close ends private SSE and refuses further native writes", async t => {
  const { base, server } = await fixture(t)
  const response = await subscribe(base)
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  assert.match(Buffer.from((await reader.read()).value).toString(),
    /^: private session event stream/)
  const closed = reader.read().then(result => result.done, () => true)
  await server.close()
  assert.equal(await Promise.race([
    closed,
    new Promise(done => setTimeout(() => done(false), 1000)),
  ]), true, "Explicit shutdown must close the active private subscription")
  assert.throws(() => server.emitSessionEvent({ conversationId: "stopped", sendId: "send",
    event: { source: "sessions_v2", type: "tool_snapshot" } }), /stream is closed/)
})

test("authenticated reconnect replays unseen native frames once with original contents and identity", async t => {
  const { base, server, journal } = await fixture(t)
  const abortFirst = new AbortController()
  t.after(() => abortFirst.abort())
  const first = await subscribe(base, OWNER, { signal: abortFirst.signal })
  assert.equal(first.status, 200)
  const packets = Array.from({ length: 4 }, (_, i) => ({
    conversationId: i % 2 ? "conversation-b" : "conversation-a",
    sendId: i % 2 ? "send-b" : "send-a",
    event: { kind: "event", sequence: i + 1, timestamp_ms: 100 + i,
      source: "sessions_v2", type: "tool_result", references: [], data: { index: i } },
  }))
  for (const packet of packets.slice(0, 2)) server.emitSessionEvent(packet)
  const acceptedIds = []
  assert.deepEqual(await frames(first.body.getReader(), 2, acceptedIds), packets.slice(0, 2))
  abortFirst.abort()
  // A tool can finish after TCP disappears. Root retains transport packets;
  // the Session and its EventPort publisher do not run again to reconstruct.
  for (const packet of packets.slice(2)) server.emitSessionEvent(packet)
  const abortSecond = new AbortController()
  t.after(() => abortSecond.abort())
  let resumed
  for (let attempt = 0; attempt < 30; attempt++) {
    resumed = await subscribe(base, OWNER, { signal: abortSecond.signal,
      headers: { "Last-Event-ID": acceptedIds.at(-1) } })
    if (resumed.status === 200) break
    assert.equal(resumed.status, 409)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(resumed.status, 200)
  assert.deepEqual(await frames(resumed.body.getReader(), 2), packets.slice(2))
  assert.equal(journal.head(), "0", "Native tool replay must never create UI journal events")
  abortSecond.abort()
})

test("send_finished follows native frames in the same private SSE replay without entering the UI journal", async t => {
  const { base, server, journal } = await fixture(t)
  const firstAbort = new AbortController()
  t.after(() => firstAbort.abort())
  const first = await subscribe(base, OWNER, { signal: firstAbort.signal })
  assert.equal(first.status, 200)
  const event = { conversationId: "conv", sendId: "send-1", event: {
    kind: "event", sequence: 1, timestamp_ms: 123,
    source: "sessions_v2", level: 2, type: "tool_call", references: [], data: {},
  } }
  server.emitSessionEvent(event)
  const beforeIds = []
  assert.deepEqual(await frames(first.body.getReader(), 1, beforeIds), [event])
  firstAbort.abort()

  const result = { conversationId: "conv", sendId: "send-1", event: {
    kind: "event", sequence: 2, timestamp_ms: 124,
    source: "sessions_v2", level: 2, type: "tool_result", references: [], data: { ok: false },
  } }
  const terminal = { kind: "send_finished", conversationId: "conv",
    sendId: "send-1", status: "failed" }
  server.emitSessionEvent(result)
  server.emitSessionEvent(terminal)
  const resumedAbort = new AbortController()
  t.after(() => resumedAbort.abort())
  let resumed
  for (let attempt = 0; attempt < 30; attempt++) {
    resumed = await subscribe(base, OWNER, { signal: resumedAbort.signal,
      headers: { "Last-Event-ID": beforeIds[0] } })
    if (resumed.status === 200) break
    assert.equal(resumed.status, 409)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(resumed.status, 200)
  const resumedIds = []
  assert.deepEqual(await frames(resumed.body.getReader(), 2, resumedIds), [result, terminal])
  assert.equal(resumedIds.length, 2)
  assert.notEqual(resumedIds[0], resumedIds[1])
  assert.equal(journal.head(), "0")
  resumedAbort.abort()
})

test("a remote LAN request cannot reach the loopback-only Session stream", async t => {
  const { base, server } = await fixture(t, OWNER, "192.168.91.20")
  assert.ok(server.remoteUrl)
  const remote = new URL(server.remoteUrl)
  const path = remote.pathname.slice(0, -"mobile/index.html".length) + "session-events"
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest(new URL(base).origin + path,
      { headers: { Host: remote.host } }, res => {
        let body = ""
        res.on("data", chunk => { body += String(chunk) })
        res.on("end", () => resolve({ status: res.statusCode, body }))
      })
    req.on("error", reject)
    req.end()
  })
  assert.equal(response.status, 404)
  assert.equal(response.body, "")
})

test("the legacy local process can subscribe without an owner token but a browser still cannot", async t => {
  const { base, server } = await fixture(t, null)
  const forbidden = await fetch(base + "session-events", {
    headers: { "sec-fetch-site": "same-origin" },
  })
  assert.equal(forbidden.status, 403)
  const abort = new AbortController()
  t.after(() => abort.abort())
  const permitted = await fetch(base + "session-events", { signal: abort.signal })
  assert.equal(permitted.status, 200)
  server.emitSessionEvent({ conversationId: "one", sendId: "two",
    event: { kind: "event", type: "tool_call" } })
  assert.equal((await frames(permitted.body.getReader(), 1))[0].event.type, "tool_call")
  abort.abort()
})

test("private SSE survives an HTTP idle deadline without Session events while public /events and /api are active", {
  timeout: 26000,
}, async t => {
  const { base, server, journal } = await fixture(t, OWNER, undefined,
    { idleTimeoutMs: 16_000, api: true })
  const abort = new AbortController()
  t.after(() => abort.abort())
  const privateResponse = await subscribe(base, OWNER, { signal: abort.signal })
  assert.equal(privateResponse.status, 200)
  const privateReader = privateResponse.body.getReader()
  const first = await privateReader.read()
  assert.match(Buffer.from(first.value).toString(), /^: private session event stream/)
  const uiResponse = await fetch(base + "events", { signal: abort.signal })
  assert.equal(uiResponse.status, 200)
  const publicReader = uiResponse.body.getReader()
  assert.match(Buffer.from((await publicReader.read()).value).toString(),
    /^: chat workspace event stream/)
  const api = () => fetch(base + "api", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ request: { method: "bootstrap" } }),
  })
  const before = await api()
  assert.equal(before.status, 200)
  assert.deepEqual((await before.json()).value, { alive: true })
  // Without private SSE heartbeats, an otherwise idle HTTP socket is severed
  // after 16s, despite other sockets carrying /api and /events traffic.
  await new Promise(done => setTimeout(done, 17_100))
  const after = await api()
  assert.equal(after.status, 200)
  assert.equal((await after.json()).error, null)
  server.emitSessionEvent({ conversationId: "idle", sendId: "run",
    event: { source: "sessions_v2", type: "tool_result", data: { ok: true } } })
  assert.deepEqual(await frames(privateReader, 1), [{
    conversationId: "idle", sendId: "run",
    event: { source: "sessions_v2", type: "tool_result", data: { ok: true } },
  }])
  assert.equal(journal.head(), "0", "SSE keepalive comments cannot become EventJournal entries")
  abort.abort()
})

test("failed EventJournal append remains fail-closed and subsequent watcher emits rethrow the original six-field error", async t => {
  const { base, server, journal } = await fixture(t)
  server.emit({ type: "before_failure" })
  assert.equal(journal.head(), "1")

  const abort = new AbortController()
  t.after(() => abort.abort())
  const live = await fetch(base + "events", { signal: abort.signal })
  assert.equal(live.status, 200)
  const reader = live.body.getReader()
  assert.match(Buffer.from((await reader.read()).value).toString(),
    /^: chat workspace event stream/)

  // Model the actual SQLite append boundary failing on its first call.
  // Preserve the original six-field root cause, including its nested error
  // and diagnostic data, instead of inventing a generic failure on retry.
  const diskError = { source: "sqlite", operation: "insert_outgoing", type: "io_error",
    message: "SQLite I/O error while writing journal", data: [{ code: "SQLITE_IOERR" }],
    causes: [] }
  const original = { source: "sequence_journal", operation: "appendOutgoing",
    type: "dependency_error", message: "Outgoing journal commit failed",
    data: [{ stream_id: journal.streamId }], causes: [diskError] }
  let appendCalls = 0
  journal.append = () => { appendCalls++; throw original }

  assert.throws(() => server.emit({ type: "render", row: { id: "first" } }),
    cause => cause === original, "First append must propagate its exact original exception")
  for (const type of ["readonly_folder_changed", "render"]) {
    assert.throws(() => server.emit({ type }),
      cause => cause === original, "Subsequent asynchronous watcher emissions must expose the stored original")
  }
  assert.equal(appendCalls, 1, "Fail-closed Root must never retry a poisoned journal")
  assert.deepEqual(original.causes, [diskError], "Nested SQLite error must not be rewritten")
  assert.equal(journal.head(), "1", "Failed appends must not advance the journal")
  const ended = await reader.read()
  assert.equal(ended.done, true, "Existing UI SSE subscriber must close after the first journal failure")
  assert.equal((await fetch(base + "events-after?after=0")).status, 503)
  assert.equal((await fetch(base + "events")).status, 503)
  abort.abort()
})
