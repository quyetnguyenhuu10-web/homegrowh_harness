/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import {
  createChatContainer,
  createChatContextUsageBuffer,
  createChatRenderBuffer,
} from "../src/index.js"

test("context window follows live usage buffer without render-buffer changes", async () => {
  const usageBuffer = createChatContextUsageBuffer({ used: 0, limit: 128000 })
  const renderBuffer = createChatRenderBuffer()
  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
    composerItems: [{ kind: "context_window", usageBuffer }],
  }), { width: 80, height: 12 })

  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Context window 0/128000")

    usageBuffer.set({ used: 42000, limit: 128000 })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Context window 42000/128000")

    usageBuffer.set({ used: null, limit: 64000 })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Context window —/64000")

    usageBuffer.set({ used: 49029, limit: 64000 })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Context window 49029/64000")
  } finally {
    ui.renderer.destroy()
  }
})
