import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openSequenceJournal } from "@hh/sequence-journal"
import { openBackendEventJournal } from "../src/event_journal.shared_leaf.ts"
import { createWorkspaceServerOwner } from "../src/server.shared_leaf.ts"

const factory = { openSequenceJournal }

async function folder() {
  const root = await mkdtemp(join(tmpdir(), "hh-backend-events-"))
  const assets = join(root, "assets")
  const databaseRoot = join(root, "db")
  await mkdir(assets)
  await writeFile(join(assets, "index.html"), "ok")
  return { root, assets, databaseRoot }
}

async function service(storage) {
  const journal = openBackendEventJournal(storage.databaseRoot, factory)
  const { openChatWorkspaceServer } = createWorkspaceServerOwner({
    createServer,
    isRequest: () => false,
    normalize_error: cause => ({
      source: "test", operation: "http", type: "dependency_error",
      message: cause instanceof Error ? cause.message : String(cause), data: [], causes: [],
    }),
  })
  const owner = await openChatWorkspaceServer(storage.assets,
    async () => { throw new Error("not part of event stream test") },
    undefined, undefined, undefined, undefined, journal)
  const base = owner.url.slice(0, -"index.html".length)
  return {
    journal, owner, base,
    close: async () => {
      await owner.close()
      journal.close()
    },
  }
}

async function replay(base, after = "0", limit = 64) {
  const result = await fetch(base + "events-after?after=" + encodeURIComponent(after)
    + "&limit=" + limit)
  return { status: result.status, body: result.status === 200 ? await result.json() : null }
}

async function consumeSse(reader, count) {
  const decoder = new TextDecoder()
  let fragment = ""
  const messages = []
  while (messages.length < count) {
    const { value, done } = await reader.read()
    if (done) throw new Error("SSE closed before required records")
    fragment += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n")
    let split
    while ((split = fragment.indexOf("\n\n")) !== -1) {
      const frame = fragment.slice(0, split)
      fragment = fragment.slice(split + 2)
      const data = frame.split("\n").find(line => line.startsWith("data: "))
      if (!data) continue
      const id = frame.split("\n").find(line => line.startsWith("id: "))
      messages.push({ id: id?.slice(4), value: JSON.parse(data.slice(6)) })
    }
  }
  return messages
}

test("backend journal persists immutable events with stable epoch across reopen", async t => {
  const storage = await folder()
  t.after(() => rm(storage.root, { recursive: true, force: true }))
  const first = openBackendEventJournal(storage.databaseRoot, factory)
  const event = { type: "text", text: "đã nhận", contextUsage: 9007199254740993n }
  const a = first.append(event)
  const b = first.append({ type: "draft_queue", conversationId: "one", drafts: [] })
  assert.equal(a.sequence, "1")
  assert.equal(b.sequence, "2")
  assert.equal(JSON.parse(a.bodyJson).contextUsage, "9007199254740993")
  assert.match(a.bodyHash, /^sha256:[a-f0-9]{64}$/)
  const epoch = first.streamEpoch
  first.close()

  const second = openBackendEventJournal(storage.databaseRoot, factory)
  try {
    assert.equal(second.streamEpoch, epoch)
    assert.equal(second.head(), "2")
    const log = second.replay("0", 2)
    assert.deepEqual(log.events.map(item => item.sequence), ["1", "2"])
    assert.equal(log.events[0].bodyJson, a.bodyJson)
    assert.equal(log.events[0].bodyHash, a.bodyHash)
    assert.equal(second.append({ type: "ready" }).sequence, "3")
    assert.throws(() => second.replay("100", 5), { type: "future_cursor" })
  } finally {
    second.close()
  }
})


test("live loopback SSE contains the committed ID/body; Last-Event-ID replays exactly", async t => {
  const storage = await folder()
  const server = await service(storage)
  t.after(async () => {
    await server.close()
    await rm(storage.root, { recursive: true, force: true })
  })
  server.owner.emit({ type: "one", value: 1 })
  server.owner.emit({ type: "two", value: 2 })
  const previous = await replay(server.base, "0")
  assert.equal(previous.status, 200)
  assert.equal(previous.body.events.length, 2)
  assert.equal(previous.body.headSequence, "2")
  assert.equal(previous.body.streamEpoch, server.journal.streamEpoch)
  const id1 = previous.body.events[0].id
  assert.deepEqual(JSON.parse(previous.body.events[0].bodyJson), { type: "one", value: 1 })

  const controller = new AbortController()
  t.after(() => controller.abort())
  const response = await fetch(server.base + "events", {
    headers: { "Last-Event-ID": id1 }, signal: controller.signal,
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /text\/event-stream/)
  const reader = response.body.getReader()
  const replayed = await consumeSse(reader, 1)
  assert.equal(replayed[0].id, previous.body.events[1].id)
  assert.deepEqual(replayed[0].value, { type: "two", value: 2 })

  // A new subscriber must remain registered after the GET body completes.
  const next = { type: "three", value: 3 }
  server.owner.emit(next)
  const abortIfStalled = setTimeout(() => controller.abort(), 2000)
  let live
  try { live = await consumeSse(reader, 1) }
  finally { clearTimeout(abortIfStalled) }
  assert.deepEqual(live, [{ id: server.journal.streamEpoch + ".3", value: next }])
  const newest = await replay(server.base, previous.body.events[1].id)
  assert.equal(newest.body.events.length, 1)
  assert.deepEqual(JSON.parse(newest.body.events[0].bodyJson), next)
  controller.abort()
})

test("read-only replay and SSE fail closed on stale epoch, future cursor, malformed cursor", async t => {
  const storage = await folder()
  const server = await service(storage)
  t.after(async () => {
    await server.close()
    await rm(storage.root, { recursive: true, force: true })
  })
  server.owner.emit({ type: "a" })
  const prefix = server.journal.streamEpoch
  assert.equal((await replay(server.base, "broken.1")).status, 400)
  assert.equal((await replay(server.base, prefix + ".999")).status, 409)
  assert.equal((await replay(server.base, "0", 513)).status, 400)
  const stale = await fetch(server.base + "events", {
    headers: { "Last-Event-ID": "old-epoch.1" },
  })
  assert.equal(stale.status, 409)
  const future = await fetch(server.base + "events?after=" + prefix + ".99")
  assert.equal(future.status, 409)
  const bogus = await fetch(server.base + "events-after?after=0&limit=64&limit=65")
  assert.equal(bogus.status, 400)
})

test("oversized open render is journaled as bounded, sequential SSE fragments and never poisons Root", async t => {
  const storage = await folder()
  const server = await service(storage)
  t.after(async () => {
    await server.close()
    await rm(storage.root, { recursive: true, force: true })
  })
  const event = { type: "render", conversationId: "c", viewId: "v", change: {
    type: "batch", mutations: [{ type: "clear" }, { type: "append",
      items: [{ id: "row-1", text: "Ảnh 🪴".repeat(350_000) }] }],
  } }
  server.owner.emit({ type: "before" })
  server.owner.emit(event)
  server.owner.emit({ type: "after" })
  const recovery = await replay(server.base, "0")
  assert.equal(recovery.status, 200)
  const fragments = recovery.body.events.slice(1, -1)
  assert.ok(fragments.length > 2)
  assert.equal(recovery.body.events.length, fragments.length + 2)
  const encoded = []
  for (const [index, row] of fragments.entries()) {
    assert.ok(Buffer.byteLength(row.bodyJson, "utf8") < 1024 * 1024,
      "every durable SSE frame must fit the 1 MiB SequenceJournal limit")
    assert.ok(Buffer.byteLength(`id: ${row.id}\ndata: ${row.bodyJson}\n\n`, "utf8") <= 1024 * 1024,
      "the complete serialized SSE frame must also remain below 1 MiB")
    const part = JSON.parse(row.bodyJson)
    assert.equal(part.type, "hh_event_fragment")
    assert.equal(part.index, index)
    assert.equal(part.total, fragments.length)
    encoded.push(Buffer.from(part.data, "base64"))
  }
  assert.deepEqual(JSON.parse(Buffer.concat(encoded).toString("utf8")), event)
  assert.deepEqual(JSON.parse(recovery.body.events.at(-1).bodyJson), { type: "after" })
  const latest = await fetch(server.base + "events?after=" + encodeURIComponent(
    recovery.body.events.at(-2).id), { signal: AbortSignal.timeout(2000) })
  assert.equal(latest.status, 200)
  const last = await consumeSse(latest.body.getReader(), 1)
  assert.equal(last[0].value.type, "after")
})

test("a genuine journal append failure still fails closed with the exact original cause", async t => {
  const storage = await folder()
  const original = { source: "sequence_journal", operation: "append_outgoing",
    type: "invalid_json", message: "Simulated durable append failure", data: [], causes: [] }
  const { openChatWorkspaceServer } = createWorkspaceServerOwner({
    createServer,
    isRequest: () => false,
    normalize_error: cause => cause,
  })
  const fakeJournal = {
    streamId: "chat-workspace", streamEpoch: "00000000-0000-4000-8000-000000000000",
    head: () => "0", append: () => { throw original },
    replay: () => ({ events: [], headSequence: "0", nextSequence: "0", hasMore: false }),
    close: () => {},
  }
  const owner = await openChatWorkspaceServer(storage.assets, async () => null,
    undefined, undefined, undefined, undefined, fakeJournal)
  t.after(async () => { await owner.close(); await rm(storage.root, { recursive: true, force: true }) })
  assert.throws(() => owner.emit({ type: "render", conversationId: "c", viewId: "v",
    change: { type: "batch", mutations: [{ type: "clear" }] } }), cause => cause === original)
  assert.throws(() => owner.emit({ type: "after" }), cause => cause === original)
})

test("an orphaned epoch or orphaned journal refuses to reset a previously issued sequence", async t => {
  const storage = await folder()
  t.after(() => rm(storage.root, { recursive: true, force: true }))
  const first = openBackendEventJournal(storage.databaseRoot, factory)
  first.append({ type: "committed" })
  first.close()
  await unlink(join(storage.databaseRoot, "chat-workspace-event-stream.epoch"))
  assert.throws(() => openBackendEventJournal(storage.databaseRoot, factory),
    /journal and stream epoch must be recovered together/)
})

test("oversized SSE recovery window must use bounded read-only pagination, never skip event 513", async t => {
  const storage = await folder()
  const server = await service(storage)
  t.after(async () => {
    await server.close()
    await rm(storage.root, { recursive: true, force: true })
  })
  for (let index = 0; index < 520; index++)
    server.owner.emit({ type: "timeline_delta", ordinal: index })
  const blocked = await fetch(server.base + "events?after=0")
  assert.equal(blocked.status, 409)
  const first = await replay(server.base, "0", 256)
  assert.equal(first.status, 200)
  assert.equal(first.body.events.length, 256)
  assert.equal(first.body.hasMore, true)
  const second = await replay(server.base, first.body.events.at(-1).id, 256)
  assert.equal(second.body.events[0].sequence, "257")
  assert.equal(second.body.events.at(-1).sequence, "512")
  const third = await replay(server.base, second.body.events.at(-1).id, 64)
  assert.equal(third.body.events[0].sequence, "513")
  assert.equal(third.body.events.at(-1).sequence, "520")
  assert.equal(third.body.hasMore, false)
})

test("128 durable live events survive listener shutdown and restart without changing payload or sequence", async t => {
  const storage = await folder()
  const first = await service(storage)
  const epoch = first.journal.streamEpoch
  for (let index = 0; index < 128; index++)
    first.owner.emit({ type: "session_event", index })
  await first.close()
  const second = await service(storage)
  t.after(async () => {
    await second.close()
    await rm(storage.root, { recursive: true, force: true })
  })
  const result = await replay(second.base, "0", 128)
  assert.equal(result.status, 200)
  assert.equal(result.body.streamEpoch, epoch)
  assert.equal(result.body.headSequence, "128")
  assert.equal(result.body.hasMore, false)
  assert.equal(result.body.events.length, 128)
  for (let index = 0; index < 128; index++) {
    assert.equal(result.body.events[index].sequence, String(index + 1))
    assert.deepEqual(JSON.parse(result.body.events[index].bodyJson),
      { type: "session_event", index })
  }
})
