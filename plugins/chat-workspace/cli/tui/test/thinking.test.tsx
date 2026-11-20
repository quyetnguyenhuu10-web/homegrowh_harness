/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { thinking } from "../src/status_response/thinking.js"

// Headless regression: never bind the test runner's real stdin.
test("thinking fixture renders and releases its owned renderer", async () => {
  const ui = await testRender(
    () => (
      <box width="100%" height="100%" flexDirection="column">
        {thinking(
          "Read the current events, determine which state should be rendered, then keep the reasoning content directly below the status row.",
          7,
        )}
      </box>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("Thinking for 7s")
  } finally {
    ui.renderer.destroy()
  }
})
