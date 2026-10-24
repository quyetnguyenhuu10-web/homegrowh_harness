import { toolDefinition } from "../tool_definitions.js";
import {
  errorPayload,
  runOpenAIExecutableTool,
  toolResult,
  type OpenAIFunctionToolCall,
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
  const args = toolCall.function.arguments;
  const edits = !Array.isArray(args) && Object.keys(args).length === 1 && Array.isArray(args.edits)
    ? args.edits : null;
  if (!edits?.length || edits.some((edit: unknown) => {
    if (typeof edit !== "object" || edit === null || Array.isArray(edit)) return true;
    return Object.keys(edit).some((key) => !["path", "old_content", "new_content"].includes(key))
      || !("path" in edit) || typeof edit.path !== "string" || !edit.path
      || !("old_content" in edit) || typeof edit.old_content !== "string"
      || !("new_content" in edit) || typeof edit.new_content !== "string";
  })) {
    return Promise.resolve(toolResult(toolCall.id, errorPayload(
      EDIT_FILE_TOOL_NAME, toolCall.id, "invalid_arguments",
      "edit_file yêu cầu { edits: [{ path, old_content, new_content }, ...] } với ít nhất một edit hợp lệ.",
    )));
  }
  return runOpenAIExecutableTool({
    toolName: EDIT_FILE_TOOL_NAME,
    executableRelativePath: EDIT_FILE_EXECUTABLE,
    executableCommand: context.nativeTools?.[EDIT_FILE_TOOL_NAME] ?? context.editFileExecutable
      ?? (process.platform === "win32"
        ? { path: EDIT_FILE_EXECUTABLE, arguments: ["--", "edit_file"] }
        : undefined),
    moduleUrl: import.meta.url,
    toolCall: { ...toolCall, function: { ...toolCall.function, arguments: edits } },
    context,
  });
}

export type {
  OpenAIFunctionToolCall,
  OpenAIFunctionToolDefinition,
  OpenAIToolResultMessage,
} from "../_shared/openai_executable_tool.js";
