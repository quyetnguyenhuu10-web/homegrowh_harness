import { ToolFailure, ToolFrame } from "../common.js"
export type TodoTask = { content: string; status: "pending" | "in_progress" | "completed" | "cancelled"; priority: "high" | "medium" | "low" }
/** Same TUI todoWriteTool(todos, success, failureMessage). */
export function todoWriteTool(todos: TodoTask[], success: boolean, failureMessage = "") {
  const done = todos.filter((todo) => todo.status === "completed").length
  const current = todos.find((todo) => todo.status === "in_progress")
    ?? todos.find((todo) => todo.status === "pending")
  return <ToolFrame title="Task progress" icon="list-todo" outcome={success ? `${done}/${todos.length} done` : "Error"}
    failed={!success} collapsible={success && todos.length > 0}
    preview={success ? <div className="tool-task-overview">
      <div className="tool-task-progress" role="progressbar" aria-label="Tasks completed"
        aria-valuemin={0} aria-valuemax={todos.length} aria-valuenow={done}>
        <span style={{ width: todos.length > 0 ? `${done / todos.length * 100}%` : "0%" }}/>
      </div>
      <div className="tool-preview__excerpt">{current ? `Current: ${current.content}` : todos.length ? "All tasks completed" : "No tasks"}</div>
    </div> : <ToolFailure message={failureMessage || "todo update failed"}/>}>
    {success && <div className="tool-todos">{todos.map((todo, index) =>
      <div className={`tool-todo status-${todo.status}`} key={index}>
        <span>{todo.status === "completed" ? "[✓]" : todo.status === "in_progress" ? "[•]" : todo.status === "cancelled" ? "[-]" : "[ ]"}</span>
        <span>{todo.content}</span>
      </div>)}</div>}
  </ToolFrame>
}
