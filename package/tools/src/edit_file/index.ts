import { toolDefinition } from "../tool_definitions.js";
import {
  runOpenAIExecutableTool,
  type OpenAIFunctionToolCall,
  type OpenAIFunctionToolDefinition,
  type OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
import type { ToolExecutionContext } from "../_shared/native_tool.js";

export const EDIT_FILE_TOOL_NAME = "edit_file";

/** Default native runtime image. Explicit path-only commands still work. */
export const EDIT_FILE_EXECUTABLE =
  process.platform === "win32"
    ? "executable/homegrowth_harness.exe"
    : "executable/edit_file";

export const editFileToolDefinition = toolDefinition(EDIT_FILE_TOOL_NAME);

export function executeEditFileToolCall(
  toolCall: OpenAIFunctionToolCall,
  context: ToolExecutionContext,
): Promise<OpenAIToolResultMessage> {
  return runOpenAIExecutableTool({
    toolName: EDIT_FILE_TOOL_NAME,
    executableRelativePath: EDIT_FILE_EXECUTABLE,
    executableCommand: context.nativeTools?.[EDIT_FILE_TOOL_NAME] ?? context.editFileExecutable
      ?? (process.platform === "win32"
        ? { path: EDIT_FILE_EXECUTABLE, arguments: ["--", "edit_file"] }
        : undefined),
    moduleUrl: import.meta.url,
    toolCall,
    context,
  });
}

export type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
