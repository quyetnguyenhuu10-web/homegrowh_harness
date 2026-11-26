import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { advanceWheel, attachInstantWheelScroll, insideNestedScroller, scrollEdgeReached, wheelPixels } from "../../../package/chat-ui-react/src/presentation/chat_container/wheel_scroll.js"
test("page requests require a physical scroll edge, never a proximity threshold", () => {
  expect(scrollEdgeReached(3, 1000, "older")).toBe(false)
  expect(scrollEdgeReached(1.7, 1000, "older")).toBe(true)
  expect(scrollEdgeReached(0, 1000, "older")).toBe(true)
  expect(scrollEdgeReached(990, 1000, "newer")).toBe(false)
  expect(scrollEdgeReached(999.8, 1000, "newer")).toBe(true)
  expect(scrollEdgeReached(998.3, 1000, "newer")).toBe(true)
  expect(scrollEdgeReached(500, 1000, "older")).toBe(false)
  expect(scrollEdgeReached(500, 1000, "newer")).toBe(false)
  expect(scrollEdgeReached(0, 0, "older")).toBe(true)
})

const viewport = (top = 300, maximum = 800) => ({
  get scrollTop() { return top },
  set scrollTop(next: number) { top = Math.max(0, Math.min(maximum, next)) },
})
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

test("wheel reaches real DOM bounds even when the cached page range is stale", () => {
  const scroll = viewport(700, 1600)
  expect(advanceWheel(scroll, cachedSize, 700, 0)).toBe(1400)
  expect(advanceWheel(scroll, cachedSize, 700, 0)).toBe(1600)
  expect(advanceWheel(scroll, cachedSize, -1600, 0)).toBe(0)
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
  const base = new URL("../../../package/chat-ui-react/src/presentation/chat_container/", import.meta.url)
  const source = readFileSync(new URL("scroll_controller.ts", base), "utf8")
  const wheel = readFileSync(new URL("wheel_scroll.ts", base), "utf8")
  const theme = readFileSync(new URL("theme.css", base), "utf8")
  expect(source).toMatch(/attachInstantWheelScroll\(node,\s*\(\) => measured\.viewportSize,\s*event => nativeWheelInput\.current\(event\), region\)/)
  expect(source).not.toContain("blockedWheelEvents")
  expect(source).toContain("pageWheelGate.wheel(event.timeStamp)")
  expect(source).toContain("detachWheel()")
  expect(wheel).toContain('addEventListener("wheel", onWheel, { passive: false })')
  expect(wheel).toContain('insideNestedScroller(viewport, event.target, event.deltaY)')
  expect(wheel).toContain("event.ctrlKey || event.metaKey")
  expect(wheel).toContain("event.preventDefault()")
  expect(wheel).toContain("onTranscriptWheel?.(event)")
  expect(wheel).toContain("requestAnimationFrame(step)")
  expect(source).not.toContain('const onWheel =')
  expect(theme).toMatch(/\.hh-chat-container \.chat-transcript \{[^}]*scroll-behavior: auto;/)
})

test("precise wheel pixels stay synchronous and non-cancelable native input is not doubled", () => {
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
  const inputPositions: number[] = []
  const release = attachInstantWheelScroll(node as unknown as HTMLDivElement, () => cachedSize, () => { inputPositions.push(node.scrollTop) })
  const incoming = (cancelable: boolean, ctrlKey = false) => {
    let canceled = false
    listener?.({
      deltaX: 0, deltaY: 2.5, deltaMode: 0, ctrlKey, metaKey: false,
      defaultPrevented: false, cancelable, target: null,
      preventDefault: () => { canceled = true },
    } as unknown as WheelEvent)
    return canceled
  }
  expect(incoming(true)).toBe(true)
  expect(node.scrollTop).toBe(202.5)
  expect(incoming(false)).toBe(false) // avoid doubling native, non-cancelable scroll
  expect(node.scrollTop).toBe(202.5)
  expect(incoming(true, true)).toBe(false) // Ctrl+wheel is zoom, not scroll
  expect(node.scrollTop).toBe(202.5)
  expect(inputPositions).toEqual([202.5, 202.5]) // both cancelable and native-only input, never zoom
  release()
  expect(removed).toBe(true)
})

test("Undo history popup and JSON detail own wheel scrolling instead of the transcript", () => {
  // The wheel controller only needs Element.closest and scroll geometry;
  // exercise its native listener without loading a browser or changing UI.
  class Target {
    constructor(
      readonly role: "popover" | "detail" | "child" | "outside",
      readonly parent: Target | null = null,
      readonly scrollHeight = 0,
      readonly clientHeight = 0,
    ) {}
    closest(selector: string): Target | null {
      if (selector.includes(".file-change-popover") && this.role === "popover") return this
      if (selector.includes(".file-change-attempt pre") && this.role === "detail") return this
      for (let current: Target | null = this.parent; current; current = current.parent) {
        if (selector.includes(".file-change-popover") && current.role === "popover") return current
        if (selector.includes(".file-change-attempt pre") && current.role === "detail") return current
      }
      return null
    }
  }
  const previousElement = Object.getOwnPropertyDescriptor(globalThis, "Element")
  Object.defineProperty(globalThis, "Element", { configurable: true, value: Target })
  let release: (() => void) | undefined
  try {
    let listener: ((event: WheelEvent) => void) | undefined
    const transcript = {
      scrollTop: 100,
      addEventListener: (_name: string, callback: (event: WheelEvent) => void) => { listener = callback },
      removeEventListener: () => {},
    }
    release = attachInstantWheelScroll(transcript as unknown as HTMLDivElement, () => cachedSize)
    const wheel = (target: Target) => {
      let prevented = false
      listener?.({
        target, deltaY: 12, deltaX: 0, deltaMode: 0,
        ctrlKey: false, metaKey: false, cancelable: true, defaultPrevented: false,
        preventDefault: () => { prevented = true },
      } as unknown as WheelEvent)
      return prevented
    }
    const longPopup = new Target("popover", null, 900, 380)
    expect(wheel(new Target("child", longPopup))).toBe(false)
    expect(transcript.scrollTop).toBe(100)
    const fittingPopup = new Target("popover", null, 300, 380)
    expect(wheel(new Target("detail", fittingPopup, 800, 220))).toBe(false)
    expect(transcript.scrollTop).toBe(100)
    // Even if the pre fits, wheel input should reach the scrolling parent popup.
    expect(wheel(new Target("detail", longPopup, 100, 220))).toBe(false)
    expect(transcript.scrollTop).toBe(100)
    // No independent overflow: preserve normal transcript wheel handling.
    expect(wheel(new Target("child", fittingPopup))).toBe(true)
    expect(transcript.scrollTop).toBe(112)
    expect(wheel(new Target("outside"))).toBe(true)
    expect(transcript.scrollTop).toBe(124)
  } finally {
    release?.()
    if (previousElement) Object.defineProperty(globalThis, "Element", previousElement)
    else Reflect.deleteProperty(globalThis, "Element")
  }
})

test("nested tool and Markdown scroll areas only own wheel while they can move further", () => {
  class Target {
    scrollTop = 0
    scrollHeight = 520
    clientHeight = 120
    closest(selector: string): Target | null {
      return selector.includes(".tool-group__scroll") ? this : null
    }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "Element")
  Object.defineProperty(globalThis, "Element", { configurable: true, value: Target })
  try {
    const node = new Target()
    const outer = {} as HTMLElement
    node.scrollTop = 80
    expect(insideNestedScroller(outer, node as unknown as HTMLElement, -80)).toBe(true)
    node.scrollTop = 0
    expect(insideNestedScroller(outer, node as unknown as HTMLElement, -80)).toBe(false)
    expect(insideNestedScroller(outer, node as unknown as HTMLElement, 80)).toBe(true)
    node.scrollTop = 400
    expect(insideNestedScroller(outer, node as unknown as HTMLElement, 80)).toBe(false)
    expect(insideNestedScroller(outer, node as unknown as HTMLElement, -80)).toBe(true)
  } finally {
    if (previous) Object.defineProperty(globalThis, "Element", previous)
    else Reflect.deleteProperty(globalThis, "Element")
  }
})

