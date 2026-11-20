import { expect, test } from "bun:test"
import { applyHostRenderChange } from "../src/chat_container/container.public.js"
import { createChatRenderBuffer } from "../src/chat_container/buffers.public.js"
import type { ChatRenderItem } from "../src/chat_container/types.js"

test("six Computer Use V2 rows pass the TUI Hub render boundary unchanged", () => {
  const buffer = createChatRenderBuffer()
  const entries = [
    { id: "session-register", type: "tool", name: "ComputerRegisterSession", payload: { active: true, success: true } },
    { id: "session-cancel", type: "tool", name: "ComputerCancelSession", payload: { active: false, success: true } },
    { id: "cu-1", type: "tool", name: "ComputerTypeTextElement", payload: {
      window: "21234", target: "Composer · 0/2", action: "Click + type · 7 characters", success: true,
    } },
    { id: "cu-2", type: "tool", name: "ComputerScreenshotWindow", payload: {
      window: "21234", image: { mime: "image/png", width: 600, height: 400 }, success: true,
    } },
    { id: "cu-3", type: "tool", name: "ComputerGetWindow", payload: {
      window: "21234", success: true,
      info: { title: "Editor", processId: 101, className: "EditorWindow",
        x: 20, y: 30, width: 600, height: 400, foreground: true, minimized: false, maximized: false },
      elements: [{ index: 1, name: "Composer", controlType: 50004, enabled: true, offscreen: false }],
      truncated: false,
    } },
    { id: "cu-4", type: "tool", name: "ComputerScanWindows", payload: {
      windows: [{ window: "21234", title: "Editor", processId: 101, foreground: true, visible: true }],
      success: true,
    } },
    { id: "cu-5", type: "tool", name: "ComputerLeftClickPoint", payload: {
      window: "21234", target: "(10, 20)", action: "Left click", success: false,
      failureMessage: "Window not found", error: { source: "computer_use_v2",
        operation: "computer_use", type: "not_found", message: "Window not found",
        data: [], causes: [{ source: "windows", operation: "IsWindow", type: "system_error",
          message: "Invalid handle", data: [{ code: 1400 }], causes: [] }],
      },
    } },
    { id: "cu-6", type: "tool", name: "ComputerListElements", payload: {
      window: "21234", success: true, truncated: false,
      elements: [{ index: 1, name: "Composer", controlType: 50004, enabled: true, offscreen: false }],
    } },
  ] as const satisfies readonly ChatRenderItem[]
  applyHostRenderChange(buffer, { type: "append", items: entries })
  expect(buffer.snapshot()).toEqual(entries)
})

test("TUI boundary rejects screenshot binary data and malformed Computer Use fields", () => {
  const buffer = createChatRenderBuffer()
  for (const invalid of [
    { id: "bad", type: "tool", name: "ComputerScreenshotWindow", payload: {
      window: "21234", success: true, image: { mime: "image/png", width: 300, height: 300 },
      image_url: "data:image/png;base64,SHOULD_NOT_PASS",
    } },
    { id: "bad", type: "tool", name: "ComputerMovePoint", payload: {
      window: "21234", action: null, target: "(10, 20)", success: true,
    } },
    { id: "bad", type: "tool", name: "ComputerGetWindow", payload: {
      window: "21234", info: null, elements: "not an array", truncated: false, success: false,
    } },
  ]) {
    // The image URL is a forbidden property at the presentation boundary:
    // transport must contain metadata only. The other cases have wrong types.
    expect(() => applyHostRenderChange(buffer, { type: "append", items: [invalid] })).toThrow()
  }
  expect(buffer.snapshot()).toEqual([])
})
