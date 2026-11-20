/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createChatContainer } from "../src/chat_container/index.js"
import { createChatRenderBuffer, createChatActivityBuffer, createChatContextUsageBuffer } from "../src/chat_container/buffers.public.js"

test("actual runtime composition paints chat across the full viewport without a terminal panel", async () => {
  const buffer = createChatRenderBuffer([{ id: "item", type: "reply", content: "PTY_RENDER_SUCCESS" }])
  const inputs: string[] = []
  const chat = () => createChatContainer({
    renderBuffer: buffer, inputBuffer: { push(input) { inputs.push(input.text) } }, requestBuffer: { push() {} },
    activityBuffer: createChatActivityBuffer(), placeholder: "TUI REAL PTY READY",
    menuData: { models: [{ model_id: "pty", name: "PTY", provider: "openai" }],
      activeModelId: "pty", accessOptions: [{ id: "none", description: "No network" }],
      contextUsageBuffer: createChatContextUsageBuffer({ used: null, limit: 32768 }) },
  })
  const ui = await testRender(chat, { width: 130, height: 35 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("PTY_RENDER_SUCCESS")
    expect(ui.captureCharFrame()).toContain("TUI REAL PTY READY")
    expect(ui.captureCharFrame()).not.toContain("Không có terminal")
    expect(ui.renderer.root.findDescendantById("hh-terminal-panel")).toBeUndefined()
    expect(ui.captureCharFrame()).toContain("Model: PTY")
    expect(ui.captureCharFrame()).toContain("Context window")
    const model = ui.renderer.root.findDescendantById("chat-composer-item-model_id")
    expect(model).toBeDefined()
    await ui.mockMouse.click(model!.x + 2, model!.y)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Select model")
    ui.mockInput.pressEscape()
    await Bun.sleep(80)
    await ui.renderOnce()
    await ui.mockInput.typeText("send via composer")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(inputs).toEqual(["send via composer"])
  } finally { ui.renderer.destroy() }
})
