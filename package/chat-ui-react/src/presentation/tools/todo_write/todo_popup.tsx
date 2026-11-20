import type { ChatRenderItem } from "../../chat_container/types.contract.js";
import type { TodoTask } from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- tool presenter owns its stylesheet
import "./todo_popup.css"

/** Derive the current visible list from ordinary transcript tool results, never a separate Todo store. */
export function latestTodoTasks(rows: readonly ChatRenderItem[]): readonly TodoTask[] | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]
    if (!row || row.type !== "tool" || (row.name !== "todowrite" && row.name !== "todo_write")) continue
    if (row.payload.success === false || !Array.isArray(row.payload.todos)) continue
    return row.payload.todos
  }
  return undefined
}

/** Read-only floating presentation of the same Todo tool data rendered in chat history. */
export function TodoWritePopup({ tasks }: { tasks?: readonly TodoTask[] }) {
  if (!tasks?.length) return null
  return <section className="todo-write-popup" aria-label="Danh sách công việc" data-tool-name="todowrite">
    <ol className="todo-write-popup__list">
      {tasks.map((task, index) => <li className="todo-write-popup__task"
        data-status={task.status} key={index}>
        <span className="todo-write-popup__slot" aria-hidden="true">
          <svg className="todo-write-popup__ring"
            width="21" height="21" viewBox="0 0 21 21">
            <circle cx="10.5" cy="10.5" r="9.5"/>
            {task.status === "completed" &&
              <path className="todo-write-popup__tick" d="M6.2 10.5 9 13.2 14.8 7.8"/>}
          </svg>
        </span>
        <span className="todo-write-popup__content">{task.content}</span>
      </li>)}
    </ol>
  </section>
}
