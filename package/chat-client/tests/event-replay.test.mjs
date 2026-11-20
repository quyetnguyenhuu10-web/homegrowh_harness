import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { test } from "node:test"
import { createChatClientState, createVerifiedClientEventReplay } from "../dist/index.js"
import { renderBuffer, reply } from "./fixtures.mjs"

const SOURCE = "12345678-1234-4234-8234-123456789abc"
const STREAM = "gateway-stream-v1"
const sha = raw => "sha256:" + createHash("sha256").update(raw, "utf8").digest("hex")
function event(sequence, viewId = "private-view", conversationId = "conv") {
  const bodyJson = JSON.stringify({ type: "render", conversationId, viewId,
    change: { type: "append", items: [reply("row-" + sequence)] } })
  return { sequence: String(sequence), sourceId: SOURCE + "." + sequence,
    sourceSequence: String(sequence), messageId: randomUUID(), bodyHash: sha(bodyJson),
    bodyJson }
}
function makeScope(events, overrides = {}) {
  let ackCursor = 0n
  let acknowledged = 0
  let applied = 0
  const callbacks = {
    async read({ conversationId, after, limit }) {
      assert.equal(conversationId, "conv")
      const current = BigInt(after)
      const rows = events.slice(Number(current), Number(current) + limit)
      const last = current + BigInt(rows.length)
      return {
        streamEpoch: STREAM, headSequence: String(events.length),
        nextSequence: String(last + 1n), hasMore: last < events.length,
        events: rows,
      }
    },
    async ack({ conversationId, sequence, bodyHash }) {
      assert.equal(conversationId, "conv")
      const current = BigInt(sequence)
      assert.equal(current, ackCursor + 1n)
      assert.equal(events[Number(current - 1n)].bodyHash, bodyHash)
      ackCursor = current
      acknowledged++
      return { status: "cursor_applied", cursor: sequence }
    },
    sha256: sha,
    decode: raw => raw,
    apply(value) {
      applied++
      return value
    },
  }
  return { ...callbacks, ...overrides,
    get counters() { return { ackCursor: ackCursor.toString(), acknowledged, applied } } }
}
function reader(source, options = {}) {
  const { counters: _counters, ...callbacks } = source
  return createVerifiedClientEventReplay({
    conversationId: "conv", viewId: "private-view", after: "0",
    limit: 512, ...callbacks, ...options,
  })
}
function ui() {
  const state = createChatClientState({
    createRenderBuffer: renderBuffer,
    navigation: { open() {} }, activity: { observe() {}, forget() {} },
    contextUsage: { set() {} },
    isRow: value => value !== null && typeof value === "object"
      && value.type === "reply" && typeof value.content === "string",
    maxRenderRows: 240,
  })
  const opened = state.open("conv", "private-view")
  return { state, opened }
}

test("520 hashed deliveries traverse 512 boundary, ACK only after existing ClientState receives each row", async () => {
  const entries = Array.from({ length: 520 }, (_, index) => event(index + 1))
  const client = ui()
  const server = makeScope(entries, { apply: next => client.state.receive(next) })
  const projection = reader(server)
  const first = await projection.pull()
  assert.deepEqual({ ...first, streamEpoch: undefined }, {
    applied: 512, hasMore: true, headSequence: "520", cursor: "512",
    streamEpoch: undefined,
  })
  assert.equal(first.streamEpoch, STREAM)
  assert.equal(client.opened.buffer.snapshot().length, 240)
  assert.equal(client.opened.buffer.snapshot()[0].id, "row-273")
  assert.equal(server.counters.acknowledged, 512)
  const second = await projection.pull()
  assert.deepEqual([second.applied, second.hasMore, second.cursor], [8, false, "520"])
  assert.equal(client.opened.buffer.snapshot()[0].id, "row-281")
  assert.equal(client.opened.buffer.snapshot().at(-1).id, "row-520")
  assert.equal(server.counters.ackCursor, "520")
  const idle = await projection.pull()
  assert.equal(idle.applied, 0)
  assert.equal(server.counters.acknowledged, 520)
  assert.equal(projection.state().blocked, false)
})

test("tampered hash, sequence gaps, foreign view, epoch mismatch and future head fail before any render/ACK", async () => {
  const entries = [event(1), event(2)]
  const cases = [
    page => ({ ...page, events: [{ ...page.events[0], bodyHash: "sha256:" + "0".repeat(64) }, page.events[1]] }),
    page => ({ ...page, events: [page.events[1], page.events[0]] }),
    page => ({ ...page, events: [{ ...page.events[0], bodyJson: event(1, "victim-view").bodyJson,
      bodyHash: sha(event(1, "victim-view").bodyJson) }, page.events[1]] }),
    page => {
      const bodyJson = JSON.stringify({ type: "activity", conversationId: "conv",
        activity: { conversationId: "conv", nested: { viewId: "another-device" } } })
      return { ...page, events: [{ ...page.events[0], bodyJson,
        bodyHash: sha(bodyJson) }, page.events[1]] }
    },
    page => {
      const bodyJson = JSON.stringify({ type: "render", conversationId: "conv",
        viewId: "private-view", change: { type: "append", metadata: { viewId: "another-device" } } })
      return { ...page, events: [{ ...page.events[0], bodyJson,
        bodyHash: sha(bodyJson) }, page.events[1]] }
    },
    page => ({ ...page, streamEpoch: "other-epoch" }),
    page => ({ ...page, headSequence: "0" }),
    page => ({ ...page, nextSequence: "100" }),
    page => ({ ...page, events: [...page.events, { ...page.events[1], messageId: page.events[0].messageId }],
      nextSequence: "4", headSequence: "3" }),
  ]
  for (const change of cases) {
    const scope = makeScope(entries)
    const originalRead = scope.read
    const projection = reader(scope, {
      streamEpoch: STREAM,
      async read(query) { return change(await originalRead(query)) },
    })
    await assert.rejects(projection.pull(), error => error.source === "chat_client")
    assert.deepEqual(scope.counters, { ackCursor: "0", acknowledged: 0, applied: 0 })
    assert.equal(projection.state().cursor, "0")
  }
})

test("applied event with lost ACK freezes reader; no fabricated ACK, replay, or blind read", async () => {
  const entries = [event(1), event(2)]
  let applied = 0, requested = 0
  const source = makeScope(entries, {
    apply: () => { applied++ },
    async ack() { throw Error("socket disconnected after server commit") },
    async read({ after, limit }) {
      requested++
      const start = Number(after)
      const rows = entries.slice(start, start + limit)
      return { streamEpoch: STREAM, headSequence: "2",
        nextSequence: String(start + rows.length + 1),
        hasMore: start + rows.length < 2, events: rows }
    },
  })
  const projection = reader(source)
  await assert.rejects(projection.pull(), /socket disconnected/)
  assert.equal(applied, 1)
  assert.equal(requested, 1)
  assert.deepEqual({ ...projection.state(), closed: undefined }, {
    cursor: "0", streamEpoch: STREAM, sourceEpoch: null, sourceSequence: null,
    blocked: true, busy: false, closed: undefined,
  })
  await assert.rejects(projection.pull(), error => error.type === "reconcile_required")
  assert.equal(requested, 1)
  assert.equal(applied, 1)
})

test("failed actual UI apply also freezes cursor before ACK; read-only fetch errors may retry explicitly", async () => {
  let attempts = 0, acks = 0
  const values = [event(1)]
  const original = makeScope(values)
  const projection = reader(original, {
    async read(query) {
      attempts++
      if (attempts === 1) throw Error("temporary read failure")
      return original.read(query)
    },
    apply() { throw Error("render crashed") },
    async ack() { acks++; return { status: "cursor_applied", cursor: "1" } },
  })
  await assert.rejects(projection.pull(), /temporary read failure/)
  assert.equal(projection.state().blocked, false)
  await assert.rejects(projection.pull(), /render crashed/)
  assert.equal(projection.state().blocked, true)
  assert.equal(projection.state().cursor, "0")
  assert.equal(acks, 0)
  await assert.rejects(projection.pull(), error => error.type === "reconcile_required")
  assert.equal(attempts, 2)
})

test("decoder cannot change View owner, malformed ACK does not advance proven cursor", async () => {
  const original = makeScope([event(1)])
  const projected = reader(original, {
    decode: raw => ({ ...raw, viewId: "another-device" }),
  })
  await assert.rejects(projected.pull(), error => error.type === "permission_denied")
  assert.equal(original.counters.acknowledged, 0)
  const smuggled = reader(original, {
    decode: raw => ({ ...raw, change: { ...raw.change,
      nested: { viewId: "another-device" } } }),
  })
  await assert.rejects(smuggled.pull(), error => error.type === "permission_denied")
  assert.equal(original.counters.acknowledged, 0)
  const second = reader(original, { ack: async () => ({ status: "cursor_applied", cursor: "999" }) })
  await assert.rejects(second.pull(), error => error.type === "unknown_outcome")
  assert.equal(second.state().blocked, true)
  assert.equal(second.state().cursor, "0")
})

test("invalid initial cursor, no pinned epoch and reentrant reads rejected", async () => {
  const original = makeScope([event(1)])
  for (const invalid of ["01", "-1", "18446744073709551616", "999999999999999999999", "NaN"])
    assert.throws(() => reader(original, { after: invalid }),
      issue => issue.type === "invalid_sequence")
  assert.throws(() => reader(original, { after: "1" }),
    issue => issue.type === "invalid_argument")
  let resolveRead
  const projected = reader(original, {
    read: () => new Promise(resolve => { resolveRead = resolve }),
  })
  const pending = projected.pull()
  await assert.rejects(projected.pull(), issue => issue.type === "busy")
  resolveRead(await original.read({ conversationId: "conv", after: "0", limit: 512 }))
  await pending
  projected.close()
  await assert.rejects(projected.pull(), issue => issue.type === "closed")
})

test("Backend source epoch and source ordinal cannot change across separate client delivery pages", async () => {
  const first = event(1), second = event(2)
  const original = makeScope([first, second])
  const secondSource = "99999999-9999-4999-8999-999999999999"
  const changed = { ...second, sourceId: secondSource + ".2" }
  let applies = 0, acks = 0
  const projected = reader(original, {
    limit: 1,
    async read(input) {
      const response = await original.read(input)
      return input.after === "1" ? { ...response, events: [changed] } : response
    },
    apply() { applies++ },
    async ack(input) { acks++; return original.ack(input) },
  })
  assert.equal((await projected.pull()).cursor, "1")
  await assert.rejects(projected.pull(), issue => issue.type === "invalid_source")
  assert.equal(applies, 1)
  assert.equal(acks, 1)
  assert.equal(projected.state().cursor, "1")
  assert.equal(projected.state().sourceEpoch, SOURCE)
})

test("resumed nonzero ACK requires persisted source identity and rejects a new Backend epoch", async () => {
  const first = event(1), second = event(2)
  const original = makeScope([first, second])
  for (const bad of [
    { after: "1", streamEpoch: STREAM },
    { after: "1", streamEpoch: STREAM, sourceEpoch: SOURCE },
    { after: "1", streamEpoch: STREAM, sourceSequence: "1" },
    { after: "0", streamEpoch: STREAM, sourceEpoch: SOURCE, sourceSequence: "1" },
    { after: "1", streamEpoch: STREAM, sourceEpoch: SOURCE, sourceSequence: "0" },
    { after: "1", streamEpoch: STREAM, sourceEpoch: "fake", sourceSequence: "1" },
  ]) {
    assert.throws(() => reader(original, bad), issue => issue.type === "invalid_argument"
      || issue.type === "invalid_sequence")
  }
  let applied = 0, acked = 0
  const options = { after: "1", streamEpoch: STREAM,
    sourceEpoch: SOURCE, sourceSequence: "1",
    apply() { applied++ },
    async ack({ sequence }) { acked++; return { status: "cursor_applied", cursor: sequence } },
  }
  const foreign = "99999999-9999-4999-8999-999999999999"
  const hijacked = reader(original, {
    ...options,
    async read(input) {
      const page = await original.read(input)
      return { ...page, events: [{ ...page.events[0], sourceId: foreign + ".2" }] }
    },
  })
  await assert.rejects(hijacked.pull(), issue => issue.type === "invalid_source")
  assert.deepEqual([applied, acked], [0, 0])
  const restored = reader(original, options)
  assert.equal((await restored.pull()).cursor, "2")
  assert.deepEqual([applied, acked], [1, 1])
  assert.equal(restored.state().sourceEpoch, SOURCE)
  assert.equal(restored.state().sourceSequence, "2")
})

test("closing during read prevents stale render and ACK; closing during apply freezes ACK", async () => {
  const source = makeScope([event(1)])
  let finishRead
  let applied = 0, acked = 0
  const pendingRead = reader(source, {
    read: () => new Promise(resolve => { finishRead = resolve }),
    apply() { applied++ },
    ack() { acked++; return { status: "cursor_applied", cursor: "1" } },
  })
  const first = pendingRead.pull()
  pendingRead.close()
  finishRead(await source.read({ conversationId: "conv", after: "0", limit: 512 }))
  await assert.rejects(first, issue => issue.type === "closed")
  assert.deepEqual([applied, acked], [0, 0])

  let finishApply
  const inFlight = reader(source, {
    apply() { applied++; return new Promise(resolve => { finishApply = resolve }) },
    ack() { acked++; return { status: "cursor_applied", cursor: "1" } },
  })
  const second = inFlight.pull()
  // The native render callback begins synchronously after the verified read.
  for (let attempt = 0; attempt < 100; attempt++) {
    if (finishApply) break
    await Promise.resolve()
  }
  assert.equal(typeof finishApply, "function")
  inFlight.close()
  finishApply()
  await assert.rejects(second, issue => issue.type === "closed")
  assert.deepEqual([applied, acked], [1, 0])
  assert.equal(inFlight.state().blocked, true)
  assert.equal(inFlight.state().cursor, "0")
})
