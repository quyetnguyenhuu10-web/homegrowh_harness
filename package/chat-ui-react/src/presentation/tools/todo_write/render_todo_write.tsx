import { ToolFrame } from "../presentation.shared_leaf.js"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import type { TodoTask } from "../../tool_renderer.types.js"
export type { TodoTask } from "../../tool_renderer.types.js"

/** Exact TaskListSquareRtl20Regular.svg supplied for the todo tool indicator. */
function TodoTaskListIcon() {
  return <svg xmlns="http://www.w3.org/2000/svg" width={15} height={15}
    viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
    <path d="M14.354 7.104a.5.5 0 1 0-.707-.708l-1.413 1.412l-.397-.362a.5.5 0 0 0-.674.738l.75.685a.5.5 0 0 0 .69-.016zm0 4.292a.5.5 0 0 1 0 .708l-1.75 1.75a.5.5 0 0 1-.691.015l-.75-.685a.5.5 0 0 1 .674-.738l.397.363l1.412-1.413a.5.5 0 0 1 .708 0M6.5 12a.5.5 0 0 0 0 1H9a.5.5 0 0 0 0-1zM6 7.5a.5.5 0 0 1 .5-.5H9a.5.5 0 0 1 0 1H6.5a.5.5 0 0 1-.5-.5M6 3a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V6a3 3 0 0 0-3-3zM4 6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>
  </svg>
}

/** Compact todo presentation; result/error ownership stays with the caller. */
export function todoWriteTool(_todos: TodoTask[]) {
  return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")}
    title={translate("tool.todo.done")} icon={<TodoTaskListIcon/>}/>
}
