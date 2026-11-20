/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { todoWriteTool, type TodoTask } from "../src/tools/todo_write/index.js"

// Headless regression: never bind the test runner's real stdin.
test("todo-write fixture renders and releases its owned renderer", async () => {
  const tasks: TodoTask[] = [
    { content: "Implement todo tool line", status: "completed", priority: "high" },
    { content: "Render current todo list in sidebar", status: "in_progress", priority: "high" },
    { content: "Wire todo state into host later", status: "pending", priority: "medium" },
    { content: "Old discarded task", status: "cancelled", priority: "low" },
  ]

  const ui = await testRender(
    () => (
      <box width="100%" height="100%" flexDirection="column">
        {todoWriteTool(tasks, true)}
        {todoWriteTool([], false, "todo update failed")}
      </box>
    ),
    { width: 140, height: 180 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("todo update failed")
  } finally {
    ui.renderer.destroy()
  }
})
