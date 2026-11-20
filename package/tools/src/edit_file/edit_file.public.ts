import { toolDefinition } from "../tool_definitions.js";
import {
  errorPayload,
  runOpenAIExecutableTool,
  toolResult,
  type OpenAIFunctionToolCall,
  type OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "../_shared/native_tool.contract.js";
import {
  EDIT_FILE_EXECUTABLE, EDIT_FILE_INVALID_MESSAGE, EDIT_FILE_MODULE_URL, EDIT_FILE_TOOL_NAME,
  editFileCommand, prepareEditFileCall,
} from "./prepare.js";

export { EDIT_FILE_EXECUTABLE, EDIT_FILE_TOOL_NAME } from "./prepare.js";
export const editFileToolDefinition = toolDefinition(EDIT_FILE_TOOL_NAME);

export function executeEditFileToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  const normalized = prepareEditFileCall(toolCall);
  if (!normalized) {
    return Promise.resolve(toolResult(toolCall.id, errorPayload(
      EDIT_FILE_TOOL_NAME, toolCall.id, "invalid_arguments",
      EDIT_FILE_INVALID_MESSAGE,
    )));
  }
  return runOpenAIExecutableTool({
    toolName: EDIT_FILE_TOOL_NAME,
    executableRelativePath: EDIT_FILE_EXECUTABLE,
    executableCommand: editFileCommand(context),
    moduleUrl: EDIT_FILE_MODULE_URL,
    toolCall: normalized,
    context,
  });
}

export type { OpenAIFunctionToolCall, OpenAIFunctionToolDefinition, OpenAIToolResultMessage } from "../_shared/tool_types.js";
