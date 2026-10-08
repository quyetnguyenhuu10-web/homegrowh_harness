/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { createChatContainer, createChatRenderBuffer, type ChatInput } from "../src/index.js"

test("composer sends the selected item values and clears input after Enter", async () => {
  const sent: ChatInput[] = []
  const ui = await testRender(() => createChatContainer({
    renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push(input) { sent.push(input) } },
    composerItems: [
      { id: "model_id", label: "Model", options: [
        { label: "First", value: "first" },
        { label: "Second", value: "second" },
      ], selectedIndex: 1 },
      { id: "access", label: "Access", options: [
        { label: "Read only", value: "read_only" },
      ] },
    ],
  }), { width: 90, height: 16 })

  try {
    await ui.renderOnce()
    await ui.mockInput.typeText("hello")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("hello")

    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent).toEqual([{
      type: "send", id: "chat-input-1", text: "hello",
      items: { model_id: "second", access: "read_only" },
    }])

    await ui.mockInput.typeText("again")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[1]).toEqual({
      type: "send", id: "chat-input-2", text: "again",
      items: { model_id: "second", access: "read_only" },
    })
  } finally {
    ui.renderer.destroy()
  }
})
