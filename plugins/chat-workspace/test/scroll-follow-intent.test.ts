import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { followBottomAfterScroll, isBottomResizeClamp } from
  "../../../package/chat-ui-react/src/presentation/chat_container/scroll_controller.js"
import { createPageBoundaryLatch } from
  "../../../package/chat-ui-react/src/presentation/chat_container/page_boundary_latch.js"

test("native streaming reflow cannot release a reader's existing bottom pin", () => {
  // At the end before a reply grows, Chromium may clamp scrollTop backwards.
  expect(followBottomAfterScroll(true, false, 1800, 1100)).toBe(true)
  // The user scrolled up: the gesture already relinquished the pin.
  expect(followBottomAfterScroll(false, false, 1800, 1100)).toBe(false)
  // Returning to the live tail reacquires it.
  expect(followBottomAfterScroll(false, false, 1800, 1800)).toBe(true)
  // A paged window with newer messages must never follow a false tail.
  expect(followBottomAfterScroll(true, true, 1800, 1800)).toBe(false)
})

test("a split resize clamp is not an upward reader gesture", () => {
  expect(isBottomResizeClamp(true, -50, false, true, false)).toBe(true)
  expect(isBottomResizeClamp(true, -50, false, false, true)).toBe(true)
  expect(isBottomResizeClamp(true, -50, true, true, true)).toBe(false)
  expect(isBottomResizeClamp(true, -50, false, false, false)).toBe(false)
  expect(isBottomResizeClamp(false, -50, false, true, true)).toBe(false)
  expect(isBottomResizeClamp(true, 50, false, true, true)).toBe(false)
})

test("scroll owner measures the new height on reflow and only user gestures unpin", () => {
  const source = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/scroll_controller.ts",
    import.meta.url), "utf8")
  expect(source).toContain("layout.current?.measureViewport()")
  expect(source).toContain("pinnedToBottom.current = followBottomAfterScroll(")
  expect(source).not.toContain("node.scrollTop < previousScrollTop.current - 1")
  expect(source).toContain('if (explicitDirection)')
  expect(source).toContain('requestPage(explicitDirection, origin, true)')
  expect(source).not.toContain('requestPage("older", origin)')
  expect(source).not.toContain('requestPage("newer", origin)')
  const nativeScroll = source.slice(source.indexOf("const onScroll ="), source.indexOf("nativeWheelInput.current ="))
  expect(nativeScroll.indexOf('scrollCorrection.matches(node.scrollTop)')).toBeLessThan(nativeScroll.indexOf('checkScrollBoundary(node, "scroll", direction)'))
  expect(source).not.toContain('if (movement !== 0) checkScrollBoundary(node)')
  expect(source).not.toContain('pointerScrolling.current || readerDirection.current === direction')
  expect(source).not.toContain("pageApproachDistance")
  expect(source).toContain('options.requestBuffer.push(request)')
  expect(source).toContain('pageTransaction.committed()')
  expect(source).toContain('event.pointerType === "touch"')
  expect(source).toContain('if (event.deltaY < 0) {')
})

test("an unchanged page edge can be requested again only after leaving it", () => {
  const latch = createPageBoundaryLatch()
  expect(latch.claim("older", "row-100")).toBe(true)
  expect(latch.claim("older", "row-100")).toBe(false)
  latch.mounted("row-100", "row-199")
  expect(latch.claim("older", "row-100")).toBe(false)
  latch.left("older")
  expect(latch.claim("older", "row-100")).toBe(true)
  latch.mounted("row-80", "row-199")
  expect(latch.claim("older", "row-80")).toBe(true)
})

test("Send is not a scroll exception; only the renderer's old-DOM geometry decides", () => {
  const directory = new URL("../../../package/chat-ui-react/src/presentation/chat_container/", import.meta.url)
  const composer = readFileSync(new URL("composer.public.tsx", directory), "utf8")
  const controller = readFileSync(new URL("scroll_controller.ts", directory), "utf8")
  expect(composer).not.toContain("pinToBottom()")
  expect(controller).not.toContain("const pinToBottom =")
  expect(controller).toContain("pinnedToBottom.current || atRestingBottom(node)")
  expect(controller).toContain("pinnedToBottom.current || atRestingBottom(scroll.current)")
  expect(controller).toContain("node.scrollHeight - node.clientHeight - node.scrollTop <= 2")
})
