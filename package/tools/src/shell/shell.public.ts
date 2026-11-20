import shellDefinition from "./definition.json" with { type: "json" };
import type { OpenAIFunctionToolDefinition } from "../_shared/tool_types.js";
import { runOpenAITypeScriptTool } from "../_shared/openai_typescript_tool.js";
import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/tool_types.js";
import type { ToolExecutionContext } from "../_shared/native_tool.shared_leaf.js";

export const SHELL_TOOL_NAME = "Shell";
// Shell is kept executable but is no longer in the standard model-facing group.
if (shellDefinition.type !== "function") throw new Error("Invalid Shell tool definition type");
export const shellToolDefinition: OpenAIFunctionToolDefinition = { ...shellDefinition, type: shellDefinition.type };

export function executeShellToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  return runOpenAITypeScriptTool({ toolName: SHELL_TOOL_NAME, toolCall, context });
}
