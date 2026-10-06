import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { installExitShortcut } from "../src/exit-shortcut.js"
import { idle } from "./helpers.js"

test("Ctrl+C is caught at renderer level regardless of focused component", async () => {
  const ui = await createTestRenderer({ width: 40, height: 10, exitOnCtrlC: false })
  let exits = 0
  const remove = installExitShortcut(ui.renderer.keyInput, async () => { ++exits })
  try {
    ui.mockInput.pressCtrlC()
    await idle()
    expect(exits).toBe(1)
  } finally {
    remove()
    ui.renderer.destroy()
  }
})
