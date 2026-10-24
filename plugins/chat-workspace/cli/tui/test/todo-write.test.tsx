/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"

import { todoWriteTool, type TodoTask } from "../src/tools/todo_write/index.js"

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

const tasks: TodoTask[] = [
  { content: "Implement todo tool line", status: "completed", priority: "high" },
  { content: "Render current todo list in sidebar", status: "in_progress", priority: "high" },
  { content: "Wire todo state into host later", status: "pending", priority: "medium" },
  { content: "Old discarded task", status: "cancelled", priority: "low" },
]

await render(
  () => (
    <box width="100%" height="100%" flexDirection="column">
      {todoWriteTool(tasks, true)}
      {todoWriteTool([], false, "todo update failed")}
    </box>
  ),
  renderer,
)
