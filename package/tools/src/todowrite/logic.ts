import type {
  OpenAIFunctionToolCall,
  OpenAIToolResultMessage,
} from "../_shared/tool_types.js";
import { requireArguments, requireString } from "../_shared/native_tool.shared_leaf.js";
import { resultMessage } from "../_shared/tool_result.shared_leaf.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";

interface TodoItem {
  content: string;
  status: string;
  priority: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const TODOWRITE_TOOL_NAME = "todowrite";

export async function executeTodowriteToolCall(
  toolCall: OpenAIFunctionToolCall,
  _context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const args = requireArguments(toolCall, TODOWRITE_TOOL_NAME);
  if (!Array.isArray(args.todos)) throw new Error("todos is required");

  const entries: unknown[] = args.todos;
  const next: TodoItem[] = entries.map((todo) => {
    if (!isRecord(todo)) {
      throw new Error("Each todo must be an object.");
    }
    return {
      content: requireString(todo.content, "todo.content"),
      status: requireString(todo.status, "todo.status"),
      priority: requireString(todo.priority, "todo.priority"),
    };
  });

  return resultMessage(toolCall, {
    title: `${next.filter((todo) => todo.status !== "completed").length} todos`,
    output: JSON.stringify(next, null, 2),
    metadata: { todos: next },
    modelText: next.length ? next.map((todo, index) =>
      `${index + 1}. [${todo.status}] [${todo.priority}] ${todo.content}`).join("\n")
      : "Todo list cleared.",
  });
}
