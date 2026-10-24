/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createChatActivityBuffer, createChatContainer, createChatRenderBuffer } from "../src/index.js"

test("Cancel has its own three-state renderer and updates the retained transcript row", async () => {
  const renderBuffer = createChatRenderBuffer([{
    id: "db-row-1", type: "tool", name: "cancel", payload: { status: "running" },
  }])
  const ui = await testRender(() => createChatContainer({ renderBuffer, inputBuffer: { push() {} } }),
    { width: 90, height: 14 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Đang đóng phiên")
    renderBuffer.update("db-row-1", {
      id: "db-row-1", type: "tool", name: "cancel", payload: { status: "completed" },
    })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Đóng thành công")
    renderBuffer.update("db-row-1", {
      id: "db-row-1", type: "tool", name: "cancel",
      payload: { status: "failed", error: {
        source: "sandbox", operation: "close", type: "system_error",
        message: "Access is denied.", data: [{ code: 5 }], causes: [],
      } },
    })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Đóng thất bại: Access is denied.")
    expect(ui.captureCharFrame()).not.toContain("Đóng thành công")
    expect(renderBuffer.snapshot()).toHaveLength(1)
  } finally {
    ui.renderer.destroy()
  }
})

test("final Cancel result appears once in transcript without a lingering activity line", async () => {
  const renderBuffer = createChatRenderBuffer([{
    id: "db-row-1", type: "tool", name: "cancel", payload: { status: "running" },
  }])
  const activityBuffer = createChatActivityBuffer("Đang đóng phiên")
  const ui = await testRender(() => createChatContainer({
    renderBuffer, activityBuffer, inputBuffer: { push() {} },
  }), { width: 90, height: 16 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Đang đóng phiên")
    renderBuffer.update("db-row-1", {
      id: "db-row-1", type: "tool", name: "cancel",
      payload: { status: "failed", error: {
        source: "host_cli", operation: "cancel", type: "state_error",
        message: "No active Session to cancel", data: [], causes: [],
      } },
    })
    activityBuffer.set("")
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame.split("Đóng thất bại: No active Session to cancel")).toHaveLength(2)
    expect(frame).not.toContain("Đang đóng phiên")
  } finally {
    ui.renderer.destroy()
  }
})
