/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { renderTool } from "../src/chat_container/container.public.js"

test("Computer Use V2 renders dedicated action tools and native action details", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("ComputerRegisterSession", { active: true, success: true })}
      {renderTool("ComputerCancelSession", { active: false, success: true })}
      {renderTool("ComputerMovePoint", { window: "12345", target: "(200, 100)", action: "Move only", success: true })}
      {renderTool("ComputerTypeTextElement", { window: "12345", target: "Composer · 0/1", action: "Click + type · 6 characters", success: true })}
      {renderTool("ComputerScreenshotWindow", { window: "12345", image: { mime: "image/png", width: 729, height: 299 }, success: true })}
      {renderTool("ComputerGetWindow", { window: "12345", success: true,
        info: { title: "Calculator", processId: 333, className: "CalcApp", x: 3, y: 4, width: 729, height: 299,
          foreground: true, minimized: false, maximized: false },
        elements: [{ index: 4, name: "Equals", controlType: 50000, enabled: true, offscreen: false }], truncated: false })}
      {renderTool("ComputerScanWindows", { success: true,
        windows: [{ window: "12345", title: "Calculator", processId: 333, foreground: true, visible: true }] })}
      {renderTool("ComputerListElements", { window: "12345", success: true, truncated: false,
        elements: [{ index: 4, name: "Equals", controlType: 50000, enabled: true, offscreen: false }] })}
      {renderTool("ComputerLeftClickPoint", { window: "12345", target: "(200, 100)", action: "Left click",
        success: false, failureMessage: "Window no longer exists" })}
    </box>
  ), { width: 118, height: 35 })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Register Computer Use")
    expect(frame).toContain("Cancel Computer Use")
    expect(frame).toContain("Session active")
    expect(frame).toContain("Session inactive")
    expect(frame).toContain("Move · Point")
    expect(frame).toContain("Type Text · Element")
    expect(frame).toContain("Move only")
    expect(frame).toContain("Click + type · 6 characters")
    expect(frame).toContain("Screenshot Window")
    expect(frame).toContain("729×299 PNG")
    expect(frame).toContain("Get Window")
    expect(frame).toContain("Scan Windows")
    expect(frame).toContain("List Elements")
    expect(frame).toContain("Window no longer exists")
  } finally { ui.renderer.destroy() }
})

test("Computer Get Window expands UIA elements without exposing original binary images", async () => {
  const ui = await testRender(() => (
    <box width="100%" flexDirection="column">
      {renderTool("ComputerGetWindow", { window: "12345", success: true,
        info: { title: "Calculator", processId: 333, className: "CalcApp", x: 3, y: 4, width: 729, height: 299,
          foreground: true, minimized: false, maximized: false },
        elements: [{ index: 4, name: "Equals", controlType: 50000, enabled: true, offscreen: false }], truncated: false })}
    </box>
  ), { width: 100, height: 20 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain("Equals")
    await ui.mockMouse.click(8, 1)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Equals")
    expect(ui.captureCharFrame()).toContain("UIA elements")
  } finally { ui.renderer.destroy() }
})
