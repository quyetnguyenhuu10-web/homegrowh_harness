import { is_hh_error, normalize_error } from "@hh/error-contract"
import { afterEach, expect, test } from "bun:test"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.js"
import { createIndexedHistoryPaging, PAGE_SIZE, MAX_RENDER_ROWS } from "../../../backend/src/backend/paging.js"
import { createSessionRowRam } from "../../../backend/src/backend/session_row_ram.js"
import type { ChatRenderItem } from "@hh/desktop-protocol"

const rowRams: ReturnType<typeof createSessionRowRam>[] = []
const testRowRam = () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  rowRams.push(ram)
  return ram
}
afterEach(async () => {
  await Promise.all(rowRams.splice(0).map(ram => ram.dispose()))
})

test("indexed Older/Newer loads only a bounded page and restores exact row order", async () => {
  const history: ChatRenderItem[] = Array.from({ length: 500 }, (_, index) => ({
    id: `row-${index + 1}`, type: "user", content: `message ${index + 1}`,
  }))
  const reads: { direction: string; anchor?: string }[] = []
  const ram = testRowRam()
  const read = async (direction: "latest" | "older" | "newer", anchor?: string) => {
    reads.push({ direction, anchor })
    const position = anchor ? history.findIndex(row => row.id === anchor) : history.length
    if (anchor && position === -1) throw Error("Missing page anchor")
    const rows = direction === "latest" ? history.slice(-PAGE_SIZE)
      : direction === "older" ? history.slice(Math.max(0, position - PAGE_SIZE), position)
      : history.slice(position + 1, position + 1 + PAGE_SIZE)
    const first = history.indexOf(rows[0])
    const tail = rows.at(-1)
    const last = tail ? history.indexOf(tail) : -1
    await ram.restoreRows("paging", rows, direction)
    return { rows, has_older: first > 0, has_newer: last >= 0 && last < history.length - 1 }
  }
  const paging = createIndexedHistoryPaging(read, () => ram.rows("paging"))
  const buffer = createChatRenderBuffer()
  const apply = async (change: Awaited<ReturnType<typeof paging.open>>) => {
    if (change.type !== "batch") throw Error("Expected a batch")
    buffer.batch(change.mutations)
  }
  await apply(await paging.open())
  expect(buffer.snapshot().map(row => row.id)).toEqual(history.slice(-PAGE_SIZE).map(row => row.id))
  await apply(await paging.page({ type: "page", direction: "older", requestId: 1 }))
  expect(buffer.snapshot().length).toBe(MAX_RENDER_ROWS)
  expect(paging.atTail()).toBe(true)
  await apply(await paging.page({ type: "page", direction: "older", requestId: 2 }))
  expect(paging.atTail()).toBe(false)
  expect(buffer.snapshot().map(row => row.id)).toEqual(history.slice(-3 * PAGE_SIZE, -PAGE_SIZE).map(row => row.id))
  await apply(await paging.page({ type: "page", direction: "newer", requestId: 3 }))
  expect(buffer.snapshot().map(row => row.id)).toEqual(history.slice(-MAX_RENDER_ROWS).map(row => row.id))
  expect(paging.atTail()).toBe(true)
  expect(reads).toEqual([
    { direction: "latest", anchor: undefined },
    { direction: "older", anchor: `row-${history.length - PAGE_SIZE + 1}` },
    { direction: "older", anchor: `row-${history.length - MAX_RENDER_ROWS + 1}` },
  ])
  expect(reads.every(call => call.direction === "latest" || !!call.anchor)).toBe(true)
})

test("latest indexed page reconciles live rows without duplicates", async () => {
  const rows: ChatRenderItem[] = [{ id: "user", type: "user", content: "hello" },
    { id: "reply", type: "reply", content: "durable" }]
  const ram = testRowRam()
  await ram.remember("paging", { id: "reply", type: "reply", content: "streaming continuation" })
  const paging = createIndexedHistoryPaging(async () => {
    await ram.restoreRows("paging", rows)
    return { rows, has_older: false, has_newer: false }
  }, () => ram.rows("paging"))
  const snapshot = await paging.open()
  if (snapshot.type !== "batch") throw Error("Missing latest page")
  expect(snapshot.mutations[1]).toEqual({ type: "append", items: [rows[0],
    { id: "reply", type: "reply", content: "streaming continuation" }] })
  expect(paging.ids()).toEqual(["user", "reply"])
})

test("active Session with fewer than one page opens and resyncs from RAM without SQLite", async () => {
  const resident: ChatRenderItem[] = [{
    id: "tool-a", type: "tool", name: "TerminalRun", payload: { status: "running" },
    lifecycle: { status: "running", startedAtMs: 1 },
  }]
  let reads = 0
  const paging = createIndexedHistoryPaging(async () => {
    reads++
    throw Error("active Session must not wait for SQLite")
  }, () => resident, () => true)
  const opened = await paging.open()
  if (opened.type !== "batch") throw Error("Missing active RAM page")
  expect(opened.mutations[1]).toEqual({ type: "append", items: [resident[0]] })
  resident[0] = { ...resident[0]!, payload: { status: "completed" },
    lifecycle: { status: "completed", startedAtMs: 1, finishedAtMs: 2 } }
  expect(await paging.sync()).toMatchObject({ atTail: true, rows: [resident[0]] })
  expect(reads).toBe(0)
})

test("the entire active timeline stays in RAM while only two pages are mounted", async () => {
  const resident: ChatRenderItem[] = Array.from({ length: 750 }, (_, i) => ({
    type: "reply", id: `r-${i + 101}`, content: String(i + 101),
  }))
  const readCalls: string[] = []
  const paging = createIndexedHistoryPaging(async (direction, anchor) => {
    readCalls.push(`${direction}:${anchor ?? ""}`)
    throw Error("RAM-only paging must not access SQLite")
  }, () => resident)
  const buffer = createChatRenderBuffer()
  const apply = (change: Awaited<ReturnType<typeof paging.open>>) => {
    if (change.type !== "batch") throw Error("Missing page")
    buffer.batch(change.mutations)
  }
  apply(await paging.open())
  expect(buffer.snapshot().map(row => row.id)).toEqual(resident.slice(-PAGE_SIZE).map(row => row.id))
  for (let i = 1; i <= 4; i++) {
    apply(await paging.page({ type: "page", direction: "older", requestId: i }))
    expect(buffer.snapshot().length).toBe(MAX_RENDER_ROWS)
  }
  expect(buffer.snapshot().map(row => row.id)).toEqual(resident.slice(-5 * PAGE_SIZE, -3 * PAGE_SIZE).map(row => row.id))
  for (let i = 5; i <= 8; i++)
    apply(await paging.page({ type: "page", direction: "newer", requestId: i }))
  expect(buffer.snapshot().map(row => row.id)).toEqual(resident.slice(-MAX_RENDER_ROWS).map(row => row.id))
  expect(paging.atTail()).toBe(true)
  expect(readCalls).toEqual([])
})

test("lagging DB does not lose or reorder resident rows when the RAM head is reached", async () => {
  const resident: ChatRenderItem[] = Array.from({ length: PAGE_SIZE * 4 }, (_, i) => ({
    type: "reply", id: `r-${i + 101}`, content: String(i + 101),
  }))
  const ram = testRowRam()
  await Promise.all(resident.map(row => ram.remember("paging", row)))
  const durable: ChatRenderItem[] = Array.from({ length: 100 }, (_, i) => ({
    type: "reply", id: `r-${i + 1}`, content: String(i + 1),
  }))
  const reads: string[] = []
  const paging = createIndexedHistoryPaging(async (direction, anchor) => {
    reads.push(`${direction}:${anchor ?? ""}`)
    if (direction === "older") throw {
      source: "database", operation: "read_display_cache_page", type: "state_error",
      message: "Page anchor was deleted or is not materialized",
      data: [{ anchor }], causes: [],
    }
    await ram.restoreRows("paging", durable, direction)
    return { rows: durable, has_older: false, has_newer: false }
  }, () => ram.rows("paging"))
  const buffer = createChatRenderBuffer()
  const apply = (change: Awaited<ReturnType<typeof paging.open>>) => {
    if (change.type !== "batch") throw Error("Missing page")
    buffer.batch(change.mutations)
  }
  apply(await paging.open())
  apply(await paging.page({ type: "page", direction: "older", requestId: 1 }))
  expect(reads).toEqual([])
  apply(await paging.page({ type: "page", direction: "older", requestId: 2 }))
  apply(await paging.page({ type: "page", direction: "older", requestId: 3 }))
  expect(reads).toEqual([])
  apply(await paging.page({ type: "page", direction: "older", requestId: 4 }))
  expect(reads).toEqual(["older:r-101", "latest:"])
  expect(buffer.snapshot().map(row => row.id)).toEqual(
    Array.from({ length: MAX_RENDER_ROWS }, (_, i) => `r-${i + 1}`))
  expect(paging.atTail()).toBe(false)
  apply(await paging.page({ type: "page", direction: "newer", requestId: 5 }))
  expect(buffer.snapshot().map(row => row.id)).toEqual(
    Array.from({ length: MAX_RENDER_ROWS }, (_, i) => `r-${i + PAGE_SIZE + 1}`))
  expect(reads).toEqual(["older:r-101", "latest:"])
})

test("a genuine disk failure propagates while the resident timeline survives", async () => {
  const resident: ChatRenderItem[] = Array.from({ length: PAGE_SIZE }, (_, i) => ({
    type: "reply", id: `r-${i + 1}`, content: "live",
  }))
  const failure = { source: "database", operation: "read_display_cache_page",
    type: "io_error", message: "storage unavailable", data: [], causes: [] }
  const paging = createIndexedHistoryPaging(async () => { throw failure }, () => resident)
  await paging.open()
  await expect(paging.page({ type: "page", direction: "older", requestId: 1 })).rejects.toBe(failure)
  expect(paging.ids()).toHaveLength(PAGE_SIZE)
})

test("a live event arriving during an Older DB read retains canonical order and no duplicates", async () => {
  const history: ChatRenderItem[] = Array.from({ length: PAGE_SIZE * 5 }, (_, i) => ({
    id: `r-${i + 1}`, type: "reply", content: String(i + 1),
  }))
  const ram = testRowRam()
  let olderStarted!: () => void
  let releaseOlder!: () => void
  const olderReading = new Promise<void>(resolve => { olderStarted = resolve })
  const olderGate = new Promise<void>(resolve => { releaseOlder = resolve })
  let reads = 0
  const paging = createIndexedHistoryPaging(async (direction, anchor) => {
    reads++
    if (direction === "latest") {
      const rows = history.slice(-PAGE_SIZE)
      await ram.restoreRows("paging", rows, "latest")
      return { rows, has_older: true, has_newer: false }
    }
    expect(direction).toBe("older")
    expect(anchor).toBe(`r-${history.length - PAGE_SIZE + 1}`)
    olderStarted()
    await olderGate
    const rows = history.slice(-MAX_RENDER_ROWS, -PAGE_SIZE)
    await ram.restoreRows("paging", rows, direction)
    return { rows, has_older: true, has_newer: true }
  }, () => ram.rows("paging"))
  const buffer = createChatRenderBuffer()
  const apply = (change: Awaited<ReturnType<typeof paging.open>>) => {
    if (change.type !== "batch") throw Error("Missing page")
    buffer.batch(change.mutations)
  }
  apply(await paging.open())
  const waiting = paging.page({ type: "page", direction: "older", requestId: 1 })
  await olderReading // Prove that SQLite is still in flight before the native event arrives.
  const live: ChatRenderItem = { id: `r-${history.length + 1}`, type: "reply", content: "newest live event" }
  await ram.remember("paging", live)
  releaseOlder()
  apply(await waiting)
  const canonical = await ram.rows("paging")
  expect(canonical.map(item => item.id)).toEqual([
    ...history.slice(-MAX_RENDER_ROWS).map(item => item.id), live.id,
  ])
  expect(canonical.at(-1)).toEqual(live)
  expect(new Set(canonical.map(item => item.id)).size).toBe(canonical.length)
  expect(buffer.snapshot().map(item => item.id)).toEqual(history.slice(-MAX_RENDER_ROWS).map(item => item.id))
  expect(paging.atTail()).toBe(false)
  apply(await paging.page({ type: "page", direction: "newer", requestId: 2 }))
  expect(buffer.snapshot().at(-1)).toMatchObject({ id: `r-${history.length + 1}`, content: "newest live event" })
  expect(reads).toBe(2)
})
