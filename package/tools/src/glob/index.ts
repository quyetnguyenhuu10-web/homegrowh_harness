import definition from "./definition.json" with { type: "json" };
import { runOpenAITypeScriptTool } from "../_shared/openai_typescript_tool.js";
import type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "../_shared/native_tool.js";

export const GLOB_TOOL_NAME = "glob";
if (definition.type !== "function") throw new Error("Invalid glob tool definition type");
export const globToolDefinition: OpenAIFunctionToolDefinition = { ...definition, type: definition.type };

export function executeGlobToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  return runOpenAITypeScriptTool({
    toolName: GLOB_TOOL_NAME,
    toolCall,
    context,
  });
}

export type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
};
