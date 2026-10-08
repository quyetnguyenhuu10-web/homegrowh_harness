/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { createChatContainer, createChatRenderBuffer } from "../src/index.js"

test("compacting context renders only the seconds pushed by main", async () => {
  const renderBuffer = createChatRenderBuffer([{
    id: "db-row-2",
    type: "tool",
    name: "summary",
    payload: { status: "running", startedAtMs: Date.now() - 60000, seconds: 2 },
  }])
  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
  }), { width: 80, height: 14 })

  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Compacting context (2s)")

    // The TUI must never derive elapsed time from startedAtMs or start a clock.
    await Bun.sleep(300)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Compacting context (2s)")

    renderBuffer.update("db-row-2", {
      id: "db-row-2",
      type: "tool",
      name: "summary",
      payload: { status: "running", startedAtMs: Date.now() - 60000, seconds: 3 },
    })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Compacting context (3s)")

    renderBuffer.update("db-row-2", {
      id: "db-row-2",
      type: "tool",
      name: "summary",
      payload: { status: "completed", seconds: 3 },
    })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Compacting context (3s)")

    renderBuffer.update("db-row-2", {
      id: "db-row-2",
      type: "tool",
      name: "summary",
      payload: { status: "failed", seconds: 3 },
    })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Compacting context failed (3s)")
  } finally {
    ui.renderer.destroy()
  }
})
