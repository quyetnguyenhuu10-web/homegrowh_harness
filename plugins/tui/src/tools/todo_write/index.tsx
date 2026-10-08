/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"
import { For, Show } from "solid-js"

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"
export type TodoPriority = "high" | "medium" | "low"

export type TodoTask = {
  content: string
  status: TodoStatus
  priority: TodoPriority
}

const theme = {
  toolTitle: "#e8ecf4",
  text: "#9ca3b0",
  dim: "#6b7280",
  warning: "#f5c451",
  success: "#00ff88",
  error: "#ff4757",
} as const

function mark(status: TodoStatus): string {
  if (status === "completed") return "[✓]"
  if (status === "in_progress") return "[•]"
  if (status === "cancelled") return "[-]"
  return "[ ]"
}

function color(status: TodoStatus): string {
  if (status === "completed") return theme.success
  if (status === "in_progress") return theme.warning
  if (status === "cancelled") return theme.dim
  return theme.text
}

export function todoWriteTool(
  todos: TodoTask[],
  success: boolean,
  failureMessage = "",
): JSX.Element {
  const count = todos.length
  const label = count === 1 ? "task" : "tasks"
  const isUpdate = todos.some((todo) => todo.status !== "pending")
  const noun = count === 1 ? "todo" : "todos"
  const completed = todos.filter((todo) => todo.status === "completed").length
  const title = isUpdate
    ? `Update ${noun} (${completed}/${count} ${label} completed)`
    : `Create ${noun} (${count} ${label})`

  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1}>
        <text fg={success ? theme.toolTitle : theme.error}>{success ? "•" : "×"}</text>
        <text fg={success ? theme.text : theme.error}>{title}</text>
      </box>

      <Show when={!success}>
        <text paddingLeft={2} fg={theme.error} wrapMode="word">
          ⎿  {failureMessage || "todo update failed"}
        </text>
      </Show>

      <Show when={success && todos.length > 0}>
        <box width="100%" paddingLeft={2} marginTop={1} flexDirection="column">
          {todoWriteSidebar(todos)}
        </box>
      </Show>
    </box>
  )
}

export function todoWriteSidebar(tasks: TodoTask[]): JSX.Element {
  return (
    <Show when={tasks.length > 0}>
      <box width="100%" flexDirection="column">
        <For each={tasks}>{(task) => (
          <box width="100%" flexDirection="row" gap={1}>
            <text flexShrink={0} fg={color(task.status)}>{mark(task.status)}</text>
            <text flexGrow={1} wrapMode="word" fg={task.status === "completed" ? theme.dim : color(task.status)}>
              {task.content}
            </text>
          </box>
        )}</For>
      </box>
    </Show>
  )
}
