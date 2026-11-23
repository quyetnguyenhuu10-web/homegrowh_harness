import { is_hh_error, normalize_error } from "@hh/error-contract"
import { afterEach, expect, test } from "bun:test"
import { createTimelineWindow } from "@hh/conversation-timeline/viewport"
import { createIndexedHistoryPaging, PAGE_SIZE } from "../src/backend/paging.js"
import { createSessionRowRam } from "../src/backend/session_row_ram.js"

const rowRams: ReturnType<typeof createSessionRowRam>[] = []
afterEach(async () => {
  await Promise.all(rowRams.splice(0).map(ram => ram.dispose()))
})

test("older history page keeps the backend cursor and does not re-read materialized rows", async () => {
  const history = Array.from({ length: 280 }, (_, i) => ({ id: `r-${i}`, type: "reply" as const, content: `${i}` }))
  const calls: string[] = []
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  rowRams.push(ram)
  const paging = createIndexedHistoryPaging(async (direction, anchor) => {
    calls.push(`${direction}:${anchor ?? ""}`)
    const index = anchor ? history.findIndex(row => row.id === anchor) : history.length
    const rows = direction === "latest" ? history.slice(-PAGE_SIZE) : direction === "older"
      ? history.slice(Math.max(0, index - PAGE_SIZE), index) : history.slice(index + 1, index + 1 + PAGE_SIZE)
    await ram.restoreRows("conversation", rows, direction)
    return { rows, has_older: rows[0]?.id !== "r-0", has_newer: rows.at(-1)?.id !== "r-279" }
  }, () => ram.rows("conversation"), () => ram.isActive("conversation"), createTimelineWindow)
  await paging.open()
  await paging.page({ type: "page", direction: "older", requestId: 1 })
  const ids = paging.ids()
  await paging.sync()
  expect(paging.ids()).toEqual(ids)
  await paging.page({ type: "page", direction: "newer", requestId: 2 })
  // Both ranges now belong to the same backend RAM buffer, and Focus/Newer
  // must not need to retrieve the already materialized rows from SQLite.
  expect(calls).toEqual(["latest:", `older:r-${history.length - PAGE_SIZE}`])
})
