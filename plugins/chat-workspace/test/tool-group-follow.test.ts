import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createToolGroupFollower, type ToolGroupViewport } from "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_follow.js"

function viewport(scrollHeight = 200, scrollTop = 100): ToolGroupViewport {
  return { scrollHeight, scrollTop, clientHeight: 100, hidden: false,
    dataset: {} as DOMStringMap }
}

test("tool-group fades only at the scroll endpoints, not in the middle", () => {
  const node = viewport(400, 300)
  const follow = createToolGroupFollower(node)
  follow.resized()
  expect(node.dataset.shadowTop).toBe("true")
  expect(node.dataset.shadowBottom).toBe("false")

  follow.wheel(-30)
  node.scrollTop = 150
  follow.scrolled()
  expect(node.dataset.shadowTop).toBe("true")
  expect(node.dataset.shadowBottom).toBe("true")

  node.scrollTop = 0
  follow.scrolled()
  expect(node.dataset.shadowTop).toBe("false")
  expect(node.dataset.shadowBottom).toBe("true")

  const styles = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/chat_container/tool_group_spacing.css",
    import.meta.url), "utf8")
  expect(styles).toContain('[data-shadow-top="true"][data-shadow-bottom="false"])::before')
  expect(styles).toContain('[data-shadow-top="false"][data-shadow-bottom="true"])::after')
})

test("internal group stays at bottom when a tool row grows, even if scroll fires before ResizeObserver", () => {
  const node = viewport()
  const follow = createToolGroupFollower(node)
  follow.resized()
  expect(node.scrollTop).toBe(100)
  node.scrollHeight = 320
  follow.scrolled() // browser emits scroll with old scrollTop after content growth
  expect(node.scrollTop).toBe(220)
  node.scrollHeight = 400
  follow.resized()
  expect(node.scrollTop).toBe(300)
  expect(node.dataset.shadowBottom).toBe("false")
  expect(node.dataset.shadowTop).toBe("true")
})

test("scrolling UP unpins only the internal group; new tool output preserves reader position", () => {
  const node = viewport()
  const follow = createToolGroupFollower(node)
  follow.resized()
  follow.wheel(-70)
  node.scrollTop = 45
  follow.scrolled()
  node.scrollHeight = 350
  follow.scrolled()
  follow.resized()
  expect(node.scrollTop).toBe(45)
  expect(node.dataset.shadowBottom).toBe("true")
})

test("manual scrollbar drag unpins; scrolling back to the actual bottom re-enables follow", () => {
  const node = viewport()
  const follow = createToolGroupFollower(node)
  follow.resized()
  follow.pointerDown()
  node.scrollTop = 70
  follow.scrolled()
  follow.pointerUp()
  node.scrollHeight = 300
  follow.resized()
  expect(node.scrollTop).toBe(70)
  node.scrollTop = 200
  follow.scrolled()
  node.scrollHeight = 380
  follow.resized()
  expect(node.scrollTop).toBe(280)
})

test("keyboard PageUp pauses following, End or downward scroll to bottom resumes it", () => {
  const node = viewport()
  const follow = createToolGroupFollower(node)
  follow.resized()
  follow.key("PageUp")
  node.scrollTop = 0
  follow.scrolled()
  node.scrollHeight = 240
  follow.resized()
  expect(node.scrollTop).toBe(0)
  node.scrollTop = 140
  follow.scrolled()
  node.scrollHeight = 280
  follow.resized()
  expect(node.scrollTop).toBe(180)
})

test("history restore keeps the visible tool rather than re-pinning a rebuilt group", () => {
  const node = viewport(6000, 0)
  const follow = createToolGroupFollower(node)
  follow.resized()
  expect(node.scrollTop).toBe(5900)
  follow.restore(3000)
  follow.resized()
  follow.scrolled()
  expect(node.scrollTop).toBe(3000)
  node.scrollHeight = 6500
  follow.resized()
  expect(node.scrollTop).toBe(3000)
})

test("initially short group follows when it first exceeds maximum height", () => {
  const node = viewport(80, 0)
  const follow = createToolGroupFollower(node)
  follow.resized()
  follow.key("Home") // no reader scroll is possible while the group is short
  node.scrollHeight = 250
  follow.scrolled()
  expect(node.scrollTop).toBe(150)
})

test("a non-user scroll event during content growth cannot disable following", () => {
  const node = viewport()
  const follow = createToolGroupFollower(node)
  follow.resized()
  node.scrollHeight = 240
  follow.scrolled()
  expect(node.scrollTop).toBe(140)
  // The scroll event from the programmatic position must stay pinned.
  follow.scrolled()
  node.scrollHeight = 270
  follow.resized()
  expect(node.scrollTop).toBe(170)
})

test("two consecutive tool groups keep independent follow states", () => {
  const first = viewport(), second = viewport()
  const firstFollow = createToolGroupFollower(first)
  const secondFollow = createToolGroupFollower(second)
  firstFollow.resized()
  secondFollow.resized()
  firstFollow.wheel(-50)
  first.scrollTop = 40
  firstFollow.scrolled()
  first.scrollHeight += 100
  second.scrollHeight += 100
  firstFollow.resized()
  secondFollow.resized()
  expect(first.scrollTop).toBe(40)
  expect(second.scrollTop).toBe(200)
})

test("an unchanged pinned viewport does not receive redundant scrollTop writes on each render", () => {
  const node = viewport()
  let writes = 0
  let current = node.scrollTop
  Object.defineProperty(node, "scrollTop", {
    get: () => current,
    set: value => { writes++; current = value },
  })
  const follow = createToolGroupFollower(node)
  follow.resized()
  follow.resized()
  expect(writes).toBe(0)
  node.scrollHeight = 300
  follow.resized()
  expect(current).toBe(200)
  expect(writes).toBe(1)
  follow.resized()
  expect(writes).toBe(1)
})
