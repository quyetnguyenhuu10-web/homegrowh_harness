import { expect, test } from "bun:test"
import { createChatRenderBuffer } from "../src/chat_container/buffers.js"
import { SCROLL_ROW_COUNT, SCROLL_TURNS, scrollFixtures } from "../demo/scroll-fixtures.js"
import { createScrollDemoPaging, SCROLL_MAX_RENDER_ITEMS, SCROLL_PAGE_SIZE } from "../demo/scroll-paging.js"

test("long demo has exactly 4,000 ordered, distinct rows with varied content", () => {
  expect(SCROLL_TURNS).toBe(1_000)
  expect(SCROLL_ROW_COUNT).toBe(4_000)
  expect(scrollFixtures).toHaveLength(4_000)
  expect(new Set(scrollFixtures.map((item) => item.id)).size).toBe(4_000)
  expect(scrollFixtures[0]?.id).toBe("scroll-1-user")
  expect(scrollFixtures.at(-1)?.id).toBe("scroll-1000-reply")
  for (let turn = 1; turn <= SCROLL_TURNS; turn++) {
    expect(scrollFixtures.slice((turn - 1) * 4, turn * 4).map((row) => row.type)).toEqual([
      "user", "thinking", "tool", "reply",
    ])
  }
  expect(new Set(scrollFixtures.filter((item) => item.type === "tool").map((item) => item.name)).size).toBe(7)
  expect(scrollFixtures.some((item) => item.type === "reply" && item.content.includes("```ts"))).toBe(true)
})

test("demo paging matches Host CLI: 120-row pages, at most 240 rows, bidirectional scrolling", async () => {
  const buffer = createChatRenderBuffer(scrollFixtures.slice(-SCROLL_PAGE_SIZE))
  const pager = createScrollDemoPaging(scrollFixtures, buffer)
  const bounds: { direction?: string; hasMore: boolean; hasOlder?: boolean; hasNewer?: boolean }[] = []
  buffer.subscribe((change) => {
    if (change.type === "batch" && change.response) {
      bounds.push({ direction: change.direction, ...change.response })
    }
  })
  const assertWindow = () => {
    const rows = buffer.snapshot()
    expect(rows.length).toBeLessThanOrEqual(SCROLL_MAX_RENDER_ITEMS)
    const first = scrollFixtures.findIndex((row) => row.id === rows[0]?.id)
    expect(first).toBeGreaterThanOrEqual(0)
    expect(rows.map((row) => row.id)).toEqual(scrollFixtures.slice(first, first + rows.length).map((row) => row.id))
  }

  expect(buffer.snapshot()).toHaveLength(SCROLL_PAGE_SIZE)
  expect(buffer.snapshot()[0]?.id).toBe(scrollFixtures.at(-SCROLL_PAGE_SIZE)?.id)
  let requestId = 1
  // Traverse the entire transcript without loading all 4,000 into the render window.
  for (let i = 0; i < 40; i++) {
    if (buffer.snapshot()[0]?.id === scrollFixtures[0]?.id) break
    pager.requestBuffer.push({ type: "page", requestId: requestId++, direction: "older" })
    await pager.whenIdle()
    assertWindow()
  }
  expect(buffer.snapshot()[0]?.id).toBe("scroll-1-user")
  expect(bounds.at(-1)).toMatchObject({ direction: "older", hasOlder: false, hasNewer: true })

  for (let i = 0; i < 40; i++) {
    if (buffer.snapshot().at(-1)?.id === scrollFixtures.at(-1)?.id) break
    pager.requestBuffer.push({ type: "page", requestId: requestId++, direction: "newer" })
    await pager.whenIdle()
    assertWindow()
  }
  expect(buffer.snapshot().at(-1)?.id).toBe("scroll-1000-reply")
  expect(bounds.at(-1)).toMatchObject({ direction: "newer", hasMore: false, hasNewer: false })
  pager.reset()
  expect(buffer.snapshot()).toHaveLength(SCROLL_PAGE_SIZE)
  expect(buffer.snapshot().at(-1)?.id).toBe("scroll-1000-reply")
})
