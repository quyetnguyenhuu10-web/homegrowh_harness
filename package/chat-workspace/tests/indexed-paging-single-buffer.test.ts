import { expect, test } from "bun:test"
import { createConversationTimeline } from "@hh/conversation-timeline/timeline"
import { createTimelineWindow } from "@hh/conversation-timeline/viewport"
import { createIndexedHistoryPaging, MAX_RENDER_ROWS, PAGE_SIZE } from "../../../backend/src/backend/paging.js"
import type { ChatRenderItem } from "@hh/desktop-protocol/types"

test("two disjoint durable windows page by their own DB anchor through one RAM timeline", async () => {
  expect(PAGE_SIZE).toBe(120)
  expect(MAX_RENDER_ROWS).toBe(240)
  const history: ChatRenderItem[] = Array.from({ length: 500 }, (_, i) =>
    ({ id: `r${i}`, type: "reply", content: String(i) }))
  const timeline = createConversationTimeline<ChatRenderItem>({ copy: value => value })
  timeline.restoreRows(history.slice(0, PAGE_SIZE), "latest",
    history.slice(0, PAGE_SIZE).map((_, i) => BigInt(i)))
  timeline.restoreRows(history.slice(-PAGE_SIZE), "newer",
    history.slice(-PAGE_SIZE).map((_, i) => BigInt(history.length - PAGE_SIZE + i)))
  const oneOwner = timeline
  const calls: { direction: string; anchor?: string;
    currentPage?: { firstRowId: string; lastRowId: string } }[] = []
  const paging = createIndexedHistoryPaging(async (direction, anchor, currentPage) => {
    calls.push({ direction, anchor, currentPage })
    const position = history.findIndex(row => row.id === anchor)
    const start = direction === "older" ? Math.max(0, position - PAGE_SIZE)
      : direction === "newer" ? position + 1 : history.length - PAGE_SIZE
    const rows = history.slice(start, start + PAGE_SIZE)
    timeline.restoreRows(rows, direction, rows.map(row => BigInt(Number(row.id!.slice(1)))))
    return { rows, has_older: start > 0, has_newer: start + rows.length < history.length }
  }, () => timeline.rows(), () => timeline.isActive(), createTimelineWindow)

  expect(paging.ids()).toEqual([])
  await paging.open()
  expect(paging.ids()).toEqual(history.slice(-PAGE_SIZE).map(row => row.id))
  expect(calls).toEqual([])
  const older = await paging.page({ direction: "older", requestId: 1 })
  expect(calls).toEqual([{ direction: "older", anchor: `r${history.length - PAGE_SIZE}`,
    currentPage: { firstRowId: "r380", lastRowId: "r499" } }])
  expect(older.mutations[0]).toMatchObject({
    type: "prepend", items: history.slice(history.length - PAGE_SIZE * 2, history.length - PAGE_SIZE),
  })
  expect(paging.ids()).toHaveLength(MAX_RENDER_ROWS)
  const further = await paging.page({ direction: "older", requestId: 2 })
  expect(calls.at(-1)).toEqual({ direction: "older", anchor: `r${history.length - PAGE_SIZE * 2}`,
    currentPage: { firstRowId: "r260", lastRowId: "r499" } })
  expect(further.mutations[0]).toMatchObject({
    type: "prepend", items: history.slice(history.length - PAGE_SIZE * 3, history.length - PAGE_SIZE * 2),
  })
  expect(paging.ids()).toHaveLength(MAX_RENDER_ROWS)
  const newer = await paging.page({ direction: "newer", requestId: 3 })
  expect(calls.at(-1)).toEqual({ direction: "newer", anchor: `r${history.length - PAGE_SIZE - 1}`,
    currentPage: { firstRowId: "r140", lastRowId: "r379" } })
  expect(newer.mutations[0]).toMatchObject({
    type: "append", items: history.slice(history.length - PAGE_SIZE),
  })
  expect(paging.ids()).toEqual(history.slice(history.length - PAGE_SIZE * 2).map(row => row.id))
  expect(timeline).toBe(oneOwner)
  expect(new Set(timeline.rows().map(row => row.id)).size).toBe(timeline.size())
})

test("native active Session can read older durable DB pages into its sole worker RAM buffer", async () => {
  const timeline = createConversationTimeline<ChatRenderItem>({ copy: value => value })
  const history: ChatRenderItem[] = Array.from({ length: 400 }, (_, i) =>
    ({ id: `row-${i}`, type: "reply", content: String(i) }))
  timeline.restoreRows(history.slice(280), "latest",
    history.slice(280).map((_, i) => BigInt(280 + i)))
  timeline.begin("native")
  for (let i = 400; i < 425; i++)
    timeline.remember({ id: `row-${i}`, type: "reply", content: String(i) })
  let reads = 0
  const paging = createIndexedHistoryPaging(async (direction, anchor) => {
    reads++
    const anchorIndex = history.findIndex(row => row.id === anchor)
    const start = direction === "older" ? Math.max(0, anchorIndex - PAGE_SIZE)
      : direction === "newer" ? anchorIndex + 1 : history.length - PAGE_SIZE
    const rows = history.slice(start, start + PAGE_SIZE)
    timeline.restoreRows(rows, direction, rows.map(row => BigInt(Number(row.id!.slice(4)))))
    return { rows, has_older: start > 0, has_newer: start + rows.length < history.length }
  }, () => timeline.rows(), () => timeline.isActive(), createTimelineWindow)
  await paging.open()
  const originalTail = paging.ids().at(-1)
  await paging.page({ direction: "older", requestId: 1 })
  expect(reads).toBe(1)
  expect(paging.ids()[0]).toBe("row-185")
  expect(paging.ids()).toContain(originalTail)
  expect(timeline.isActive()).toBe(true)
  expect(timeline.get("row-424")?.activeSessionId).toBe("native")
  expect(paging.ids().length).toBeLessThanOrEqual(MAX_RENDER_ROWS)
})

test("after reaching ordinal 1, newer page trim and RAM eviction allow paging back past ordinal 7", async () => {
  // Reproduces the 246-row DB in which the reported web-search reply is row 7.
  // A false hasOlder flag at the oldest edge must not survive a newer trim.
  const history: ChatRenderItem[] = Array.from({ length: 246 }, (_, i) =>
    ({ id: `row-${i + 1}`, type: "reply", content: String(i + 1) }))
  const timeline = createConversationTimeline<ChatRenderItem>({ copy: value => value })
  const add = (rows: ChatRenderItem[], direction: "latest" | "older" | "newer") =>
    timeline.restoreRows(rows, direction, rows.map(row => BigInt(Number(row.id!.slice(4)))))
  const calls: { direction: string; anchor?: string }[] = []
  const read = async (direction: "latest" | "older" | "newer", anchor?: string) => {
    calls.push({ direction, anchor })
    const ordinal = Number(anchor?.slice(4))
    const next = direction === "older"
      ? history.slice(Math.max(0, ordinal - 1 - PAGE_SIZE), ordinal - 1)
      : direction === "newer" ? history.slice(ordinal, ordinal + PAGE_SIZE)
        : history.slice(-PAGE_SIZE)
    add(next, direction)
    return { rows: next, has_older: next.length > 0 && next[0]!.id !== "row-1",
      has_newer: next.length > 0 && next.at(-1)!.id !== "row-246" }
  }
  add(history.slice(-PAGE_SIZE), "latest")
  const pager = createIndexedHistoryPaging(read, () => timeline.rows(), () => false, createTimelineWindow)
  await pager.open()
  await pager.page({ direction: "older", requestId: 1 }) // 127 -> [7..126]
  expect(pager.ids()[0]).toBe("row-7")
  await pager.page({ direction: "older", requestId: 2 }) // 7 -> [1..6]
  expect(pager.ids()[0]).toBe("row-1")
  await pager.page({ direction: "newer", requestId: 3 }) // [1..240] -> [7..246]
  expect(pager.ids()[0]).toBe("row-7")
  timeline.evictPersisted(pager.ids(), PAGE_SIZE) // DB-only rows 1..6 are evicted
  expect(timeline.has("row-1")).toBe(false)
  const previousReads = calls.length
  const older = await pager.page({ direction: "older", requestId: 4 })
  expect(calls.slice(previousReads)).toEqual([{ direction: "older", anchor: "row-7" }])
  expect(older.mutations[0]).toMatchObject({
    type: "prepend", items: history.slice(0, 6),
  })
  expect(pager.ids()[0]).toBe("row-1")
  expect(older.response?.hasOlder).toBe(false)
})
