import { toolDefinition } from "../tool_definitions.js";
import { runOpenAITypeScriptTool } from "../_shared/openai_typescript_tool.js";
import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "../_shared/native_tool.js";

export const SHELL_TOOL_NAME = "Shell";
export const shellToolDefinition = toolDefinition(SHELL_TOOL_NAME);

export function executeShellToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  return runOpenAITypeScriptTool({ toolName: SHELL_TOOL_NAME, toolCall, context });
}
