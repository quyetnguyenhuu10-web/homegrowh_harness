import { expect, test } from "bun:test"
import { createMonotonicHeight } from "../../../package/chat-workspace/src/presentation/chat_container/monotonic_height.js"

function fixture(initialHeight: number) {
  const properties = new Map<string, string>()
  const content = {
    scrollHeight: initialHeight,
    style: {
      get minHeight() { return properties.get("min-height") ?? "" },
      set minHeight(value: string) { properties.set("min-height", value) },
      removeProperty(name: string) { properties.delete(name) },
    },
  }
  return { content, properties }
}

test("monotonic min-height only increases even if later Markdown shrinks", () => {
  const { content } = fixture(240)
  const floor = createMonotonicHeight(content)
  floor.capture()
  expect(content.style.minHeight).toBe("max(100%, 240px)")
  content.scrollHeight = 360
  floor.capture()
  expect(content.style.minHeight).toBe("max(100%, 360px)")
  content.scrollHeight = 120
  floor.capture()
  expect(content.style.minHeight).toBe("max(100%, 360px)")
})

test("changing the render window resets the floor, allowing a smaller next page", () => {
  const { content } = fixture(900)
  const floor = createMonotonicHeight(content)
  floor.capture()
  expect(content.style.minHeight).toBe("max(100%, 900px)")
  floor.reset()
  expect(content.style.minHeight).toBe("")
  content.scrollHeight = 180
  floor.capture()
  expect(content.style.minHeight).toBe("max(100%, 180px)")
})

test("the height floor has no dependency on scroll position or scroll follow state", () => {
  const { content } = fixture(100)
  const floor = createMonotonicHeight(content)
  floor.capture()
  content.scrollHeight = 200
  floor.capture()
  expect(content.style.minHeight).toBe("max(100%, 200px)")
  content.scrollHeight = 0
  floor.capture()
  expect(content.style.minHeight).toBe("max(100%, 200px)")
})
