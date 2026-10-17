import { ToolFrame } from "../presentation.shared_leaf.js"
import type { TodoTask } from "../../tool_renderer.types.js"
export type { TodoTask } from "../../tool_renderer.types.js"
/** Compact todo presentation; result/error ownership stays with the caller. */
export function todoWriteTool(_todos: TodoTask[]) {
  return <ToolFrame title="Updated the to-do list" icon="list-todo"/>
}
