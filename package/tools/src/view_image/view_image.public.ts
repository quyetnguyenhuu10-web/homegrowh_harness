import { toolDefinition } from "../tool_definitions.js";
import { runOpenAITypeScriptTool } from "../_shared/openai_typescript_tool.js";
import type { OpenAIFunctionToolCall, OpenAIToolResultMessage } from "../_shared/tool_types.js";
import type { ToolExecutionContext } from "../_shared/native_tool.shared_leaf.js";

export const VIEW_IMAGE_TOOL_NAME = "view_image";
export const viewImageToolDefinition = toolDefinition(VIEW_IMAGE_TOOL_NAME);

export function executeViewImageToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  return runOpenAITypeScriptTool({ toolName: VIEW_IMAGE_TOOL_NAME, toolCall, context });
}
