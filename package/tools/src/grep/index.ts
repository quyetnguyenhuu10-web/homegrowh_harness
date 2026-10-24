import definition from "./definition.json" with { type: "json" };
import { runOpenAITypeScriptTool } from "../_shared/openai_typescript_tool.js";
import type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "../_shared/native_tool.js";

export const GREP_TOOL_NAME = "grep";
if (definition.type !== "function") throw new Error("Invalid grep tool definition type");
export const grepToolDefinition: OpenAIFunctionToolDefinition = { ...definition, type: definition.type };

export function executeGrepToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  return runOpenAITypeScriptTool({
    toolName: GREP_TOOL_NAME,
    toolCall,
    context,
  });
}

export type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
};
