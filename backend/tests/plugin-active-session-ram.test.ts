import { is_hh_error, normalize_error } from "@hh/error-contract"
import { expect, test } from "bun:test"
import { createSessionRowRam, ROW_BUFFER_WORKERS } from "../src/backend/session_row_ram.js"
import { createIndexedHistoryPaging, PAGE_SIZE } from "../src/backend/paging.js"
import { createDesktopUiState } from "../../package/chat-workspace/src/ui/state.public.js"
import { createTimelineWindow } from "@hh/conversation-timeline/viewport"
import { error, isRenderItem } from "@hh/desktop-protocol"
import type { ChatRenderItem } from "@hh/desktop-protocol"

const reply = (id: string, content: string): ChatRenderItem => ({ type: "reply", id, content })
const createState = () => createDesktopUiState({ error, isRenderItem })

test("active Session RAM never reads, consumes, or accepts replacement data from DB", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  try {
  await ram.restoreRows("a", [reply("cold", "old row")])
  await ram.begin("a", "native-send")
  const active = await Promise.all(Array.from({ length: PAGE_SIZE * 3 }, (_, index) =>
    ram.remember("a", reply("native-" + index, "live:" + index))))
  expect(active.every(row => row.activeSessionId === "native-send")).toBe(true)
  await ram.restoreRows("a", [reply("native-0", "STALE DB"), reply("cold", "STALE COLD")])
  expect(await ram.get("a", "native-0")).toMatchObject({ content: "live:0", activeSessionId: "native-send" })
  expect(await ram.get("a", "cold")).toMatchObject({ content: "old row" })
  let dbReads = 0
  const paging = createIndexedHistoryPaging(async () => {
    dbReads++
    throw Error("active native Session must never invoke DB while opening/resyncing")
  }, () => ram.rows("a"), () => ram.isActive("a"), createTimelineWindow)
  const opened = await paging.open()
  if (opened.type !== "batch") throw Error("Unexpected page")
  const mounted = opened.mutations.flatMap(m => m.type === "append" ? m.items : [])
  // UI mounts only one bounded window. The 360 live rows stay in backend RAM.
  expect(mounted.filter(row => row.activeSessionId === "native-send")).toHaveLength(PAGE_SIZE)
  expect(mounted[0]).toMatchObject({ id: "native-" + (PAGE_SIZE * 2) })
  expect((await paging.sync()).rows.filter(row => row.activeSessionId === "native-send"))
    .toHaveLength(PAGE_SIZE * 2)
  expect(await ram.activeRows("a")).toHaveLength(PAGE_SIZE * 3)
  expect(dbReads).toBe(0)
  expect(ram.isActive("a")).toBe(true)
  let mismatch: unknown
  try { await ram.handoff("a", "other-session") } catch (cause) { mismatch = cause }
  expect(mismatch).toMatchObject({ message: expect.stringContaining("identity mismatch") })
  // Handoff is explicit and must come from the Session owner after its native
  // terminal result. No paging or database callback is authorized to do this.
  expect(await ram.handoff("a", "native-send")).toBeUndefined()
  const resident = await ram.rows("a")
  expect(resident.filter(row => row.sendId === "native-send")).toHaveLength(PAGE_SIZE * 3)
  expect(resident.every(row => row.activeSessionId === undefined)).toBe(true)
  expect(ram.isActive("a")).toBe(false)
  expect((await ram.rows("a")).at(-1)).toMatchObject({
    id: "native-" + (PAGE_SIZE * 3 - 1), content: "live:" + (PAGE_SIZE * 3 - 1),
  })
  await ram.begin("a", "next-native-send")
  expect(await ram.activeRows("a")).toEqual([])
  expect(await ram.rows("a")).toHaveLength(PAGE_SIZE * 3 + 1)
  } finally { await ram.dispose() }
})

test("an active Session and its focus snapshot keep the single UI viewport bounded", () => {
  const ui = createState()
  const view = ui.open("a", "active-view")
  const active = Array.from({ length: PAGE_SIZE * 3 }, (_, index): ChatRenderItem =>
    ({ ...reply(`native-${index}`, String(index)), activeSessionId: "running" }))
  ui.receive({ type: "render", conversationId: "a", viewId: view.viewId,
    change: { type: "append", items: active } })
  expect(view.buffer.snapshot().map(row => row.id)).toEqual(active.slice(-PAGE_SIZE * 2).map(row => row.id))
  expect(ui.resync({ conversationId: "a", viewId: view.viewId, atTail: true,
    rows: active, activities: [{ conversationId: "a", sendId: "running", status: "running" }],
    status: "Running", conversations: [] })).toBe(true)
  expect(view.buffer.snapshot().map(row => row.id)).toEqual(active.slice(-PAGE_SIZE * 2).map(row => row.id))
})

test("DB and native updates share one timeline and preserve chronological row positions", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  try {
  await ram.restoreRows("one", [reply("db-4", "4"), reply("db-5", "5")])
  await ram.begin("one", "run")
  await ram.remember("one", reply("active", "native"))
  await ram.restoreRows("one", [reply("db-1", "1"), reply("db-2", "2"), reply("db-3", "3")], "older")
  expect((await ram.rows("one")).map(row => row.id)).toEqual([
    "db-1", "db-2", "db-3", "db-4", "db-5", "active",
  ])
  expect((await ram.get("one", "active"))?.activeSessionId).toBe("run")
  await ram.handoff("one", "run")
  expect((await ram.rows("one")).map(row => row.id)).toEqual([
    "db-1", "db-2", "db-3", "db-4", "db-5", "active",
  ])
  } finally { await ram.dispose() }
})

test("four real worker_threads distribute active conversation buffers with stable owner affinity", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  try {
  expect(ram.workerCount).toBe(ROW_BUFFER_WORKERS)
  const threadIds = await ram.workerThreadIds()
  expect(threadIds).toHaveLength(4)
  expect(threadIds.every(id => Number.isSafeInteger(id) && id > 0)).toBe(true)
  expect(new Set(threadIds).size).toBe(4)
  const assigned = Array.from({ length: 12 }, (_, i) => `owner-${i}`)
  for (const owner of assigned) {
    await ram.begin(owner, `send-${owner}`)
    await ram.remember(owner, reply(`${owner}:1`, owner))
  }
  const counts = Array.from({ length: ROW_BUFFER_WORKERS }, () => 0)
  for (const owner of assigned) counts[ram.workerFor(owner)]!++
  expect(counts).toEqual([3, 3, 3, 3])
  expect(await ram.workerOwnerCounts()).toEqual(counts)
  for (const owner of assigned) {
    const before = ram.workerFor(owner)
    await ram.restoreRows(owner, [reply(`${owner}:0`, "history")], "older")
    expect(ram.workerFor(owner)).toBe(before)
    expect((await ram.rows(owner)).map(row => row.id)).toEqual([`${owner}:0`, `${owner}:1`])
  }
  } finally { await ram.dispose() }
})

test("a delayed DB page cannot move an updated old tool below a newer native reply", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  try {
  await ram.restoreRows("owner", [reply("r1", "old 1"), reply("r2", "old 2")])
  await ram.begin("owner", "send")
  await ram.remember("owner", reply("r3", "native 3"))
  await ram.remember("owner", reply("r2", "native updates earlier row"))
  await ram.remember("owner", reply("r4", "native 4"))
  // This indexed page overlaps live rows and has another historical row in
  // the middle; it must not simply prepend/append an independent RAM tier.
  await ram.restoreRows("owner", [reply("r1", "stale"), reply("r2", "stale"),
    reply("r2.5", "DB gap"), reply("r3", "stale")], "older")
  expect((await ram.rows("owner")).map(row => row.id)).toEqual(["r1", "r2", "r2.5", "r3", "r4"])
  expect(await ram.get("owner", "r2")).toMatchObject({ content: "native updates earlier row" })
  expect((await ram.activeRows("owner")).map(row => row.id)).toEqual(["r2", "r3", "r4"])
  expect(await ram.handoff("owner", "send")).toBeUndefined()
  expect((await ram.rows("owner")).map(row => row.id)).toEqual(["r1", "r2", "r2.5", "r3", "r4"])
  expect((await ram.rows("owner")).every(row => !row.activeSessionId)).toBe(true)
  } finally { await ram.dispose() }
})

test("durable ordinals route disjoint DB pages around resident native rows", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  try {
  await ram.restoreRows("one", [reply("db-10", "10")], "latest", [10n])
  await ram.begin("one", "session")
  await ram.remember("one", reply("native", "running"))
  // No shared ID between these pages and the mounted rows. Source role must
  // not decide their positions; the SQLite ordinals do.
  await ram.restoreRows("one", [reply("db-20", "20"), reply("db-30", "30")], "latest", [20n, 30n])
  await ram.restoreRows("one", [reply("db-5", "5")], "older", [5n])
  expect((await ram.rows("one")).map(row => row.id)).toEqual([
    "db-5", "db-10", "db-20", "db-30", "native",
  ])
  expect((await ram.get("one", "native"))?.activeSessionId).toBe("session")
  await ram.handoff("one", "session")
  expect((await ram.rows("one")).map(row => row.id)).toEqual([
    "db-5", "db-10", "db-20", "db-30", "native",
  ])
  } finally { await ram.dispose() }
})

test("worker RPC serializes same-owner writes, returns cloned payloads, and releases forgotten owners", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  try {
    await ram.begin("owner", "native")
    const first = reply("a", "initial")
    const writes = [
      ram.remember("owner", first),
      ram.remember("owner", reply("a", "updated")),
      ram.remember("owner", reply("b", "later")),
    ]
    await Promise.all(writes)
    first.content = "changed in caller"
    expect((await ram.rows("owner")).map(row => row.content)).toEqual(["updated", "later"])
    expect((await ram.get("owner", "a"))?.activeSessionId).toBe("native")
    expect(await ram.has("owner", "b")).toBe(true)
    expect(await ram.has("owner", "unknown")).toBe(false)
    const lane = ram.workerFor("owner")
    expect((await ram.workerOwnerCounts())[lane]).toBe(1)
    await ram.handoff("owner", "native")
    expect(ram.isActive("owner")).toBe(false)
    await ram.forget("owner")
    expect((await ram.workerOwnerCounts())[lane]).toBe(0)
    expect(await ram.rows("owner")).toEqual([])
  } finally { await ram.dispose() }
})

test("dispose rejects queued worker calls and future requests with structured errors", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  // Attach the rejection handler before dispose settles in the same tick.
  const pending = ram.remember("closing", reply("queued", "unfinished"))
    .then(() => null, cause => cause as unknown)
  await ram.dispose()
  const failure = await pending
  expect(failure).toMatchObject({ source: "chat_workspace", operation: "dispose",
    type: "worker_error", data: [], causes: [] })
  let afterClose: unknown
  try { await ram.rows("closing") } catch (cause) { afterClose = cause }
  expect(afterClose).toMatchObject({ source: "chat_workspace", operation: "rows",
    type: "worker_error", data: [], causes: [] })
})
