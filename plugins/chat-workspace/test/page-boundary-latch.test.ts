import { expect, test } from "bun:test"
import { createPageBoundaryLatch } from "../../../package/chat-workspace/src/presentation/chat_container/page_boundary_latch.js"

test("wheel/scroll/PageDown at one mounted edge can claim only one page", () => {
  const latch = createPageBoundaryLatch()
  latch.mounted("first-120", "last-120")
  expect(latch.claim("newer", "last-120")).toBe(true)
  for (let i = 0; i < 50; i++) expect(latch.claim("newer", "last-120")).toBe(false)
  latch.mounted("first-120", "last-120")
  expect(latch.claim("newer", "last-120")).toBe(false)
  latch.mounted("first-240", "last-240")
  expect(latch.claim("newer", "last-240")).toBe(true)
})

test("moving backward and returning to a visited page permits paging again", () => {
  const latch = createPageBoundaryLatch()
  latch.mounted("page-A", "tail-A")
  expect(latch.claim("older", "page-A")).toBe(true)
  expect(latch.claim("older", "page-A")).toBe(false)
  latch.mounted("page-B", "tail-B")
  expect(latch.claim("older", "page-B")).toBe(true)
  latch.mounted("page-A", "tail-A")
  expect(latch.claim("older", "page-A")).toBe(true)
})

test("rejected pages may be retried, successful edges cannot; directions are independent", () => {
  const latch = createPageBoundaryLatch()
  latch.mounted("head", "tail")
  expect(latch.claim("older", "head")).toBe(true)
  expect(latch.claim("newer", "tail")).toBe(true)
  latch.rejected("older")
  expect(latch.claim("older", "head")).toBe(true)
  expect(latch.claim("newer", "tail")).toBe(false)
  expect(latch.claim("older", undefined)).toBe(false)
})
