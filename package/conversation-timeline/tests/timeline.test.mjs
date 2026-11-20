import { test } from "node:test"
import assert from "node:assert/strict"
import { createConversationTimeline, createTimelineWindow } from "../dist/index.js"
const row = (id, content = id) => ({ id, type: "reply", content })
const ids = rows => rows.map(item => item.id)
const error = (operation, type) => value => {
  assert.deepEqual(Object.keys(value).sort(), ["causes", "data", "message", "operation", "source", "type"])
  assert.equal(value.source, "conversation_timeline")
  assert.equal(value.operation, operation)
  if (type) assert.equal(value.type, type)
  return true
}

test("live rows and overlapping/disjoint durable pages retain one stable order and resident content", () => {
  const timeline = createConversationTimeline()
  timeline.restoreRows([row("r1"), row("r2")])
  timeline.begin("send")
  timeline.remember(row("r3")); timeline.remember(row("r2", "live update")); timeline.remember(row("r4"))
  timeline.restoreRows([row("r1", "stale"), row("r2", "stale"), row("r2.5"), row("r3", "stale"), row("r3")], "older")
  assert.deepEqual(ids(timeline.rows()), ["r1", "r2", "r2.5", "r3", "r4"])
  assert.equal(timeline.get("r2").content, "live update")
  assert.deepEqual(ids(timeline.activeRows()), ["r2", "r3", "r4"])
  assert.equal(timeline.isActive(), true)
  assert.throws(() => timeline.handoff("other"), error("handoff", "state_error"))
  assert.equal(timeline.isActive(), true)
  assert.equal(timeline.handoff("send"), undefined)
  assert.equal(timeline.isActive(), false)
  assert.equal(timeline.rows().some(item => item.activeSessionId), false)
  assert.deepEqual(ids(timeline.rows()), ["r1", "r2", "r2.5", "r3", "r4"])
})

test("bigint ordinals position nonoverlapping history around native rows without a second timeline", () => {
  const timeline = createConversationTimeline()
  const base = 90071992547409930n
  timeline.restoreRows([row("db10")], "latest", [base + 10n])
  timeline.begin("send"); timeline.remember(row("native"))
  timeline.restoreRows([row("db20"), row("db30")], "latest", [base + 20n, base + 30n])
  timeline.restoreRows([row("db5")], "older", [base + 5n])
  assert.deepEqual(ids(timeline.rows()), ["db5", "db10", "db20", "db30", "native"])
  assert.equal(timeline.get("native").activeSessionId, "send")
  timeline.handoff("send")
  assert.deepEqual(ids(timeline.rows()), ["db5", "db10", "db20", "db30", "native"])
})

test("durable compaction evicts in-place on the SAME timeline without touching an active Send", () => {
  const timeline = createConversationTimeline({ copy: value => value })
  const singleOwner = timeline
  const history = Array.from({ length: 500 }, (_, i) => row(`r${i}`))
  timeline.restoreRows(history, "latest", history.map((_, i) => BigInt(i)))
  timeline.begin("live")
  const before = timeline.rows()
  assert.equal(timeline.evictPersisted(["r50", "r250"], 3), 500)
  assert.deepEqual(timeline.rows(), before)
  timeline.handoff("live")
  assert.equal(timeline.evictPersisted(["r50", "r250"], 3), 5)
  assert.equal(timeline, singleOwner)
  assert.deepEqual(ids(timeline.rows()), ["r50", "r250", "r497", "r498", "r499"])
  assert.equal(timeline.has("r300"), false)
  assert.throws(() => timeline.evictPersisted([""], 3), error("evict_persisted"))
  assert.throws(() => timeline.evictPersisted([], -1), error("evict_persisted"))
  assert.deepEqual(ids(timeline.rows()), ["r50", "r250", "r497", "r498", "r499"])
  timeline.restoreRows(history.slice(47, 50), "older", [47n, 48n, 49n])
  assert.deepEqual(ids(timeline.rows()), ["r47", "r48", "r49", "r50", "r250", "r497", "r498", "r499"])
  timeline.begin("next")
  assert.equal(timeline.remember(row("r500")).activeSessionId, "next")
  assert.equal(timeline.isActive(), true)
})

test("default copying isolates ingress, egress and nested payloads across instances", () => {
  const a = createConversationTimeline(), b = createConversationTimeline()
  const incoming = { ...row("one"), payload: { values: [1] } }
  const returned = a.remember(incoming)
  incoming.payload.values.push(2); returned.payload.values.push(3)
  a.rows()[0].payload.values.push(4); a.get("one").payload.values.push(5)
  assert.deepEqual(a.get("one").payload.values, [1])
  assert.equal(b.get("one"), undefined)
  a.begin("send"); assert.equal(b.isActive(), false)
  assert.deepEqual(a.remember({ content: "unkeyed" }), { content: "unkeyed" })
  assert.equal(a.size(), 1)
})

test("invalid history and copier/predicate failures preserve state and original structured errors", () => {
  const timeline = createConversationTimeline()
  timeline.remember(row("one")); timeline.begin("send")
  assert.throws(() => timeline.begin("second"), error("begin", "state_error"))
  const before = timeline.rows()
  for (const ordinals of [[], [-1n], [1], [null]])
    assert.throws(() => timeline.restoreRows([row("two")], "older", ordinals), error("restore"))
  assert.throws(() => timeline.restoreRows([row("two"), { id: "bad", payload: { fn() {} } }]), error("copy", "dependency_error"))
  assert.deepEqual(timeline.rows(), before)
  const original = { source: "caller", operation: "remove", type: "io_error", message: "original",
    data: [{ path: "exact", code: 5 }], causes: [] }
  assert.throws(() => timeline.handoff("send", () => { throw original }), value => value === original)
  assert.equal(timeline.isActive(), true)
  assert.deepEqual(timeline.rows(), before)
  timeline.handoff("send")
  assert.equal(timeline.isActive(), false)
})

test("handoff removes only explicitly rejected user rows, never finalizes a resident terminal tool", () => {
  const timeline = createConversationTimeline()
  timeline.begin("failed")
  timeline.remember({ id: "user", type: "user", inputId: "failed", content: "draft" })
  timeline.remember({ id: "terminal", type: "tool", payload: { status: "running" } })
  assert.equal(timeline.handoff("failed", item => item.type === "user" && item.inputId === "failed"), undefined)
  assert.equal(timeline.has("user"), false)
  assert.equal(timeline.get("terminal").payload.status, "running")
  assert.equal(timeline.get("terminal").activeSessionId, undefined)
  timeline.remove("terminal"); assert.equal(timeline.size(), 0)
})

test("bounded cursor pages independently of source lifecycle and never loses full history", () => {
  const timeline = createConversationTimeline()
  const history = Array.from({ length: 20 }, (_, i) => row(`r${i}`))
  timeline.restoreRows(history); timeline.begin("active")
  const cursor = createTimelineWindow({ pageSize: 3, maxRows: 6, hasOlder: false })
  assert.deepEqual(ids(cursor.open(timeline.rows()).mutations[1].items), ["r17", "r18", "r19"])
  const first = cursor.page(timeline.rows(), { direction: "older", requestId: 1 })
  assert.deepEqual(first.response, { requestId: 1, hasMore: true, hasOlder: true, hasNewer: false })
  const next = cursor.page(timeline.rows(), { direction: "older", requestId: 2 })
  assert.deepEqual(next.mutations.at(-1), { type: "trim_end", count: 3 })
  assert.equal(cursor.atTail(), false)
  const saved = cursor.ids()
  assert.deepEqual(cursor.sync(timeline.rows()), { atTail: false, rows: [] })
  timeline.remember(row("r20")); cursor.live(row("r20"))
  assert.deepEqual(cursor.ids(), saved)
  assert.equal(timeline.size(), 21)
  assert.equal(timeline.isActive(), true)
  cursor.page(timeline.rows(), { direction: "newer", requestId: 3 })
  const tail = cursor.page(timeline.rows(), { direction: "newer", requestId: 4 })
  assert.equal(tail.response.hasNewer, false)
  assert.equal(cursor.ids().at(-1), "r20")
  assert.equal(cursor.sync(timeline.rows()).rows.length, 6)
  assert.equal(timeline.isActive(), true)
})

test("cursor sizes and requests fail explicitly without changing its IDs", () => {
  for (const options of [{ pageSize: 0, maxRows: 2 }, { pageSize: 3, maxRows: 2 }, { pageSize: 1.1, maxRows: 4 }])
    assert.throws(() => createTimelineWindow(options), error("window"))
  const cursor = createTimelineWindow({ pageSize: 2, maxRows: 4 })
  cursor.open([row("one"), row("two")])
  for (const request of [{ direction: "wrong", requestId: 1 }, { direction: "older", requestId: NaN }])
    assert.throws(() => cursor.page([], request), error("page"))
  assert.deepEqual(cursor.ids(), ["one", "two"])
})

test("many overlapping pages never duplicate identities or overwrite resident snapshots", () => {
  const timeline = createConversationTimeline()
  const history = Array.from({ length: 500 }, (_, i) => row(`r${i}`))
  timeline.restoreRows(history.slice(300), "latest", history.slice(300).map((_, i) => BigInt(i + 300)))
  timeline.begin("run")
  for (let i = 0; i < 100; i++) {
    const id = `r${300 + i}`
    timeline.remember(row(id, `live${i}`))
    timeline.restoreRows(history.slice(i, i + 350), "older", history.slice(i, i + 350).map((_, n) => BigInt(n + i)))
  }
  const rows = timeline.rows()
  assert.equal(new Set(ids(rows)).size, rows.length)
  for (let i = 0; i < 100; i++) assert.equal(timeline.get(`r${300 + i}`).content, `live${i}`)
  assert.equal(rows.length, 500)
})

test("explicit live-tail policy keeps buffered live events admissible only while an Older page does not trim", () => {
  const cursor = createTimelineWindow({ pageSize: 2, maxRows: 4, hasOlder: false })
  const rows = [row("one"), row("two")]
  cursor.open(rows)
  rows.push(row("live"))
  const change = cursor.page(rows, { direction: "older", requestId: 1 }, { keepLiveTail: true })
  assert.equal(change.response.hasNewer, false)
  assert.equal(cursor.atTail(), true)
  cursor.live(rows[2])
  assert.deepEqual(cursor.ids(), ["one", "two", "live"])
})

test("moving the front edge on newer pages, live rows, or resync reopens older paging", () => {
  const rows = Array.from({ length: 6 }, (_, i) => row(`r${i + 1}`))
  const newer = createTimelineWindow({ pageSize: 2, maxRows: 4, hasOlder: false })
  newer.open(rows.slice(0, 2))
  newer.page(rows.slice(0, 4), { direction: "newer", requestId: 1 })
  assert.equal(newer.hasOlder(), false) // oldest row is still mounted
  const moved = newer.page(rows, { direction: "newer", requestId: 2 })
  assert.deepEqual(newer.ids(), ["r3", "r4", "r5", "r6"])
  assert.equal(moved.response.hasOlder, true)
  assert.equal(newer.hasOlder(), true)

  const live = createTimelineWindow({ pageSize: 2, maxRows: 3, hasOlder: false })
  live.open(rows.slice(0, 2))
  live.live(rows[2]); live.live(rows[3])
  assert.equal(live.hasOlder(), true)
  assert.deepEqual(live.ids(), ["r2", "r3", "r4"])

  const resync = createTimelineWindow({ pageSize: 2, maxRows: 3, hasOlder: false })
  resync.open(rows.slice(0, 2))
  resync.sync(rows.slice(0, 4))
  assert.equal(resync.hasOlder(), true)
  assert.deepEqual(resync.ids(), ["r2", "r3", "r4"])
})
