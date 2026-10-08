/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { createChatContainer, createChatRenderBuffer } from "../src/index.js"

test("Thinking shows one complete snapshot and keeps its persisted duration", async () => {
  const renderBuffer = createChatRenderBuffer()
  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
  }), { width: 80, height: 14 })

  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain("Thinking for")
    renderBuffer.append([{
      id: "db-row-4", type: "thinking", content: "Final reasoning", seconds: 3,
    }])
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Thinking for 3s")
    expect(ui.captureCharFrame()).toContain("Final reasoning")
    await Bun.sleep(300)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Thinking for 3s")
  } finally {
    ui.renderer.destroy()
  }
})
