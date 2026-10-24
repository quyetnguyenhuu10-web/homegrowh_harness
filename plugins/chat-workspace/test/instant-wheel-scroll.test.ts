import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { advanceWheel, attachInstantWheelScroll, pageApproachDistance, wheelPixels } from "../../../package/chat-workspace/src/presentation/chat_container/wheel_scroll.js"
test("desktop prefetches within the final viewport, with a bounded lead distance", () => {
  expect(pageApproachDistance(100)).toBe(280)
  expect(pageApproachDistance(600)).toBe(900)
  expect(pageApproachDistance(1200)).toBe(1600)
})

const viewport = (top = 300) => ({ scrollTop: top })
const cachedSize = { clientHeight: 500, maximum: 800 }

test("wheel steps advance scrollTop immediately instead of launching smooth scrolling", () => {
  const scroll = viewport()
  expect(advanceWheel(scroll, cachedSize, -120, 0)).toBe(180)
  expect(scroll.scrollTop).toBe(180)
  expect(advanceWheel(scroll, cachedSize, 40, 0)).toBe(220)
  expect(scroll.scrollTop).toBe(220)
  expect(advanceWheel(scroll, cachedSize, -2000, 0)).toBe(0)
  expect(advanceWheel(scroll, cachedSize, 5000, 0)).toBe(800)
})

test("wheel deltas preserve line, page and trackpad pixel units", () => {
  const scroll = viewport(100)
  expect(wheelPixels(2, 1, 500)).toBe(32)
  expect(wheelPixels(-1, 2, 500)).toBe(-500)
  expect(wheelPixels(2.5, 0, 500)).toBe(2.5)
  expect(wheelPixels(Number.NaN, 0, 500)).toBe(0)
  expect(advanceWheel(scroll, cachedSize, 2.5, 0)).toBe(102.5)
})

test("transcript installs a non-passive wheel listener without altering nested panes or user pin rules", () => {
  const base = new URL("../../../package/chat-workspace/src/presentation/chat_container/", import.meta.url)
  const source = readFileSync(new URL("scroll_controller.ts", base), "utf8")
  const wheel = readFileSync(new URL("wheel_scroll.ts", base), "utf8")
  const theme = readFileSync(new URL("theme.css", base), "utf8")
  expect(source).toContain("attachInstantWheelScroll(node, () => measured.viewportSize)")
  expect(source).toContain("detachWheel()")
  expect(wheel).toContain('addEventListener("wheel", onWheel, { passive: false })')
  expect(wheel).toContain('insideNestedScroller(viewport, event.target)')
  expect(wheel).toContain("event.ctrlKey || event.metaKey")
  expect(wheel).toContain("event.preventDefault()")
  expect(theme).toMatch(/\.hh-chat-container \.chat-transcript \{[^}]*scroll-behavior: auto;/)
})

test("native wheel cancels easing and changes the viewport synchronously", () => {
  let listener: ((event: WheelEvent) => void) | undefined
  let removed = false
  const node = {
    scrollTop: 200,
    addEventListener: (_type: string, callback: (event: WheelEvent) => void, options: { passive: boolean }) => {
      expect(options.passive).toBe(false)
      listener = callback
    },
    removeEventListener: () => { removed = true },
  }
  const release = attachInstantWheelScroll(node as unknown as HTMLDivElement, () => cachedSize)
  const incoming = (cancelable: boolean, ctrlKey = false) => {
    let canceled = false
    listener?.({
      deltaX: 0, deltaY: 37, deltaMode: 0, ctrlKey, metaKey: false,
      defaultPrevented: false, cancelable, target: null,
      preventDefault: () => { canceled = true },
    } as unknown as WheelEvent)
    return canceled
  }
  expect(incoming(true)).toBe(true)
  expect(node.scrollTop).toBe(237)
  expect(incoming(false)).toBe(false) // avoid doubling native, non-cancelable scroll
  expect(node.scrollTop).toBe(237)
  expect(incoming(true, true)).toBe(false) // Ctrl+wheel is zoom, not scroll
  expect(node.scrollTop).toBe(237)
  release()
  expect(removed).toBe(true)
})

