import { expect, test } from "bun:test"
import { createPageBoundaryLatch } from "../../../package/chat-ui-react/src/presentation/chat_container/page_boundary_latch.js"
import { createPageTransaction } from "../../../package/chat-ui-react/src/presentation/chat_container/page_transaction.js"

const response = (id: number, rejected = false) =>
  ({ requestId: id, hasMore: true, hasOlder: true, hasNewer: true, rejected })

test("one page transaction is locked until matching RPC result AND DOM commit", () => {
  const page = createPageTransaction(createPageBoundaryLatch())
  const events: string[] = []
  page.subscribe(state => events.push(state.phase))
  page.mounted("row-100", "row-199")
  const request = page.begin("older", "row-100", true, "scroll")
  expect(request).toEqual({ type: "page", requestId: 1, direction: "older" })
  expect(page.begin("newer", "row-199", true, "wheel", true)).toBeNull()
  expect(page.received(response(22))).toBeNull()
  expect(page.active()).toBe(true)
  expect(page.delayed(1)).toBe(true)
  expect(page.begin("older", "row-100", true, "wheel", true)).toBeNull()
  expect(page.received(response(1))).toBe("older")
  expect(page.active()).toBe(true)
  expect(page.committed()).toBe(true)
  expect(page.active()).toBe(false)
  expect(page.committed()).toBe(false)
  expect(page.begin("older", "row-100", true, "scroll")).toBeNull()
  page.left("older")
  expect(page.begin("older", "row-100", true, "scroll")?.requestId).toBe(2)
  expect(events).toEqual(["requested", "delayed", "received", "committed", "requested"])
})

test("backend rejection frees the same edge for a user-initiated retry", () => {
  const page = createPageTransaction(createPageBoundaryLatch())
  page.mounted("row-100", "row-199")
  const first = page.begin("older", "row-100", true, "wheel", true)!
  expect(page.received(response(first.requestId, true))).toBe("older")
  expect(page.value()).toMatchObject({ phase: "rejected", requestId: first.requestId })
  expect(page.active()).toBe(false)
  const retry = page.begin("older", "row-100", true, "retry", true)!
  expect(retry.requestId).toBe(first.requestId + 1)
  expect(page.value()).toMatchObject({ phase: "requested", origin: "retry" })
  expect(page.rejected(retry.requestId)).toBe(true)
  expect(page.value().phase).toBe("rejected")
})

test("newly mounted page boundary opens one new request without a proximity guess", () => {
  const page = createPageTransaction(createPageBoundaryLatch())
  page.mounted("row-100", "row-199")
  const first = page.begin("older", "row-100", true, "scroll")!
  expect(page.received(response(first.requestId))).toBe("older")
  page.mounted("row-60", "row-199")
  expect(page.begin("older", "row-60", true, "scroll")).toBeNull() // still waiting for DOM commit
  expect(page.committed()).toBe(true)
  expect(page.begin("older", "row-60", true, "scroll")?.requestId).toBe(first.requestId + 1)
})
