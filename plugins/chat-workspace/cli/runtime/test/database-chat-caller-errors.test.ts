import { expect, test } from "bun:test"
import { createChatRenderBuffer } from "../../tui/src/index.js"
import type { DatabaseApi } from "../src/lib/database-api.contract.js"
import { createDatabaseChatCaller } from "../src/package/host_chat.public.js"

test("a page read failure reports through the callback without poisoning the paging queue", async () => {
  const received: unknown[] = []
  const receipts: { requestId: number; hasMore: boolean; rejected?: boolean }[] = []
  const renderBuffer = createChatRenderBuffer([
    { type: "reply", id: "db-row-10", content: "existing" },
  ])
  renderBuffer.subscribe(change => {
    if (change.type === "batch" && change.response)
      receipts.push(change.response)
  })
  let reads = 0
  const database = {
    async page() {
      if (++reads === 1) throw new Error("failed to read previous page")
      return { events: [], has_older: false, has_newer: false }
    },
  } as unknown as DatabaseApi
  const caller = createDatabaseChatCaller(database,
    { directory: "fixture", file: "conversation.db" }, renderBuffer,
    { onError: (error) => received.push(error) })

  caller.requestBuffer.push({ type: "page", requestId: 1, direction: "older" })
  const end = Date.now() + 3000
  while (received.length === 0 && Date.now() < end) await Bun.sleep(5)
  expect(received).toHaveLength(1)
  expect(received[0]).toBeInstanceOf(Error)
  expect(receipts).toContainEqual({ requestId: 1, hasMore: true, rejected: true })

  caller.requestBuffer.push({ type: "page", requestId: 2, direction: "older" })
  const later = Date.now() + 3000
  for (;;) {
    if (reads >= 2 || Date.now() >= later) break
    await Bun.sleep(5)
  }
  expect(reads).toBeGreaterThanOrEqual(2)
  expect(received).toHaveLength(1)
})
