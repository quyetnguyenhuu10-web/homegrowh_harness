/** @jsxImportSource @opentui/solid */

import { ScrollBoxRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import {
  createChatContainer,
  createChatRenderBuffer,
  type ChatRenderItem,
} from "../src/index.js"

const rows = (count: number): ChatRenderItem[] => Array.from({ length: count }, (_, index) => ({
  id: `row-${index}`,
  type: "user" as const,
  content: `message ${index} ${"x".repeat(120)}`,
}))

const bottom = (scroll: ScrollBoxRenderable): number => {
  const contentHeight = scroll.content.getLayoutNode().getComputedLayout().height
  const viewportHeight = scroll.viewport.getLayoutNode().getComputedLayout().height
  return Math.max(0, contentHeight - viewportHeight)
}

test("latest replacement follows bottom but preserves a manual scroll anchor", async () => {
  const renderBuffer = createChatRenderBuffer(rows(12))
  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
  }), { width: 80, height: 16 })

  try {
    await ui.renderOnce()
    await Bun.sleep(0)
    await ui.renderOnce()

    const scroll = ui.renderer.root.findDescendantById("chat-scroll") as ScrollBoxRenderable
    expect(scroll.scrollTop).toBe(bottom(scroll))

    renderBuffer.batch([
      { type: "clear" },
      { type: "append", items: rows(13) },
    ])
    await Bun.sleep(0)
    await ui.renderOnce()
    expect(scroll.scrollTop).toBe(bottom(scroll))

    scroll.scrollTop = Math.max(0, bottom(scroll) - 3)
    const oldTop = scroll.scrollTop
    renderBuffer.batch([
      { type: "clear" },
      { type: "append", items: rows(14) },
    ])
    await Bun.sleep(0)
    await ui.renderOnce()
    expect(scroll.scrollTop).toBe(oldTop)
  } finally {
    ui.renderer.destroy()
  }
})
