import { expect, test } from "bun:test"
import { capturePageAnchor, pageAnchorTarget, createScrollCorrectionTracker } from "../../../package/chat-workspace/src/presentation/chat_container/page_anchor.js"

const box = (id: string, top: number, height = 40) => ({ id, top, bottom: top + height })

test("page snapshots hold the first visible stable ID, not total scrollHeight", () => {
  const anchor = capturePageAnchor([box("a", -45), box("b", -5), box("c", 35)], 80, 100)
  expect(anchor?.candidates[0]).toEqual({ id: "b", offset: -5 })
  // Prepend 200 pixels and trim 180 pixels BELOW the viewport: net height
  // growth is 20, but the visible message moved by 200.
  const moved = new Map([["b", 195], ["c", 235]])
  expect(pageAnchorTarget(anchor, id => moved.get(id), 100, 1000)).toBe(300)
})

test("newer page plus trim_start preserves the same fractional viewport coordinate", () => {
  const anchor = capturePageAnchor([box("visible", -12.25), box("next", 27.75)], 90, 612.5)
  expect(pageAnchorTarget(anchor, id => id === "visible" ? -212.75 : undefined, 612.5, 1500)).toBe(412)
})

test("removed first anchor falls through to the next retained visible row, not an unrelated index", () => {
  const anchor = capturePageAnchor([box("removed", -5), box("retained", 35), box("later", 75)], 80, 100)
  expect(pageAnchorTarget(anchor, id => id === "retained" ? 55 : undefined, 100, 500)).toBe(120)
  expect(pageAnchorTarget(anchor, () => undefined, 100, 500)).toBeNull()
})

test("resize uses the saved row offset even when changes above and below have zero net height", () => {
  const anchor = capturePageAnchor([box("message", -8)], 100, 200)
  // A row above grows 35 while a row below shrinks 35.
  expect(pageAnchorTarget(anchor, () => 27, 200, 800)).toBe(235)
  // The next observer delivery after correction must be idempotent.
  expect(pageAnchorTarget(anchor, () => -8, 235, 800)).toBe(235)
})

test("empty/zero-height rows and unreachable coordinates do not invent an anchor or overscroll", () => {
  expect(capturePageAnchor([], 100, 0)).toBeNull()
  const anchor = capturePageAnchor([box("", 0), box("hidden", 0, 0), box("shown", 12)], 100, 0)
  expect(anchor?.candidates[0].id).toBe("shown")
  expect(pageAnchorTarget(anchor, () => -100, 0, 200)).toBe(0)
  expect(pageAnchorTarget(anchor, () => 1000, 0, 200)).toBe(200)
})

test("only scroll events at the applied correction are ignored; real input cannot be swallowed", () => {
  const corrections = createScrollCorrectionTracker()
  expect(corrections.matches(30)).toBe(false) // no write means no synthetic event
  corrections.record(100)
  expect(corrections.matches(100)).toBe(true)
  expect(corrections.matches(100.2)).toBe(true) // duplicate browser notification
  expect(corrections.matches(85)).toBe(false) // first real drag/keyboard movement
  expect(corrections.matches(100)).toBe(false)
  corrections.record(50)
  corrections.clear() // explicit wheel/pointer/PageUp intent
  expect(corrections.matches(50)).toBe(false)
})
