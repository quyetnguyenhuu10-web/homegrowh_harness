/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { createChatContainer, createChatRenderBuffer } from "../src/index.js"

test("assistant replies render markdown in the terminal", async () => {
  const renderBuffer = createChatRenderBuffer([{
    id: "reply-1",
    type: "reply",
    content: [
      "# Heading",
      "",
      "This is **bold** and `inline code`.",
      "",
      "- first",
      "- second",
      "",
      "```ts",
      "const value = 1",
      "```",
    ].join("\n"),
  }])

  const ui = await testRender(() => createChatContainer({
    renderBuffer,
    inputBuffer: { push() {} },
  }), { width: 90, height: 40 })

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Heading")
    expect(frame).toContain("bold")
    expect(frame).toContain("inline code")
    expect(frame).toContain("first")
    expect(frame).toContain("second")
    expect(frame).toContain("const value = 1")
    expect(frame).not.toContain("**bold**")
    expect(frame).not.toContain("# Heading")
  } finally {
    ui.renderer.destroy()
  }
})

